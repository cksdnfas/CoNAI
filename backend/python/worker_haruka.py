"""Haruka tagger (KaraKaraWitch): 98k Danbooru tags on an EVA02-Base 448px backbone, CPU or GPU.

The model classes follow the pinned repository's model card; parameter names match its checkpoint.
"""
import json
from typing import Dict, List, Optional

import numpy as np
import timm
import torch
import torch.nn as nn
from huggingface_hub import hf_hub_download
from PIL import Image
from safetensors.torch import load_file

from worker_dtypes import half_dtype

REPO = "KaraKaraWitch/haruka-tagger"
REVISION = "a65f3de8a32da3a40eec6b41bd45b47ad1a1e7be"
FILES = ["haruka-tagger.safetensors", "haruka-tagger_metadata.json"]
MODEL_NAME = "haruka"
BATCH_LIMIT = 8  # frames per forward pass; caps activation memory on long videos
ARTIST_THRESHOLD = 0.25  # the model card's recommended value; the sliders only cover general and character
RATING_KEYS = {"rating_g": "general", "rating_s": "sensitive", "rating_q": "questionable", "rating_e": "explicit"}
MEAN = [0.485, 0.456, 0.406]
STD = [0.229, 0.224, 0.225]


class MHAttnPool(nn.Module):
    """Two-level attention pooling: coarse trunk queries, then child queries branching off each trunk."""

    def __init__(self, dim: int, num_heads: int = 16, num_queries: int = 18, leaf_dim: int = 64, pool_mode: str = "slot_sigmoid"):
        super().__init__()
        self.num_heads = num_heads
        self.head_dim = dim // num_heads
        self.num_queries = num_queries
        self.num_coarse = min(6, num_queries)
        self.branches = num_queries // self.num_coarse
        self.slot_sigmoid = pool_mode == "slot_sigmoid"
        self.out_dim = num_queries * leaf_dim
        self.norm = nn.LayerNorm(dim)
        self.kv = nn.Linear(dim, dim * 2)
        self.q_coarse = nn.Parameter(torch.zeros(1, self.num_coarse, dim))
        self.trunk_norm = nn.LayerNorm(dim)
        self.q_child = nn.Parameter(torch.zeros(1, self.num_coarse, self.branches, dim))
        self.child_q_norm = nn.LayerNorm(dim)
        self.leaf_norm = nn.LayerNorm(dim)
        if self.slot_sigmoid:
            self.q_coarse_bias = nn.Parameter(torch.zeros(1, 1, self.num_coarse, 1))
            self.q_child_bias = nn.Parameter(torch.zeros(1, 1, num_queries, 1))
        self.leaf_proj_weight = nn.Parameter(torch.zeros(num_queries, dim, leaf_dim))
        self.leaf_proj_bias = nn.Parameter(torch.zeros(num_queries, leaf_dim))

    def _heads(self, x: torch.Tensor) -> torch.Tensor:
        return x.reshape(x.shape[0], x.shape[1], self.num_heads, self.head_dim).transpose(1, 2)

    def _attention(self, query: torch.Tensor, key: torch.Tensor, bias_name: str) -> torch.Tensor:
        logits = (self._heads(query) @ key.transpose(-2, -1)) * self.head_dim ** -0.5
        if self.slot_sigmoid:
            return torch.softmax(logits, dim=-2) * torch.sigmoid(logits + getattr(self, bias_name))
        return torch.softmax(logits, dim=-1)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        batch, _, dim = x.shape
        k, v = (self._heads(part) for part in self.kv(self.norm(x)).chunk(2, dim=-1))

        attn_c = self._attention(self.q_coarse.expand(batch, -1, -1), k, "q_coarse_bias")
        z_coarse = self.trunk_norm((attn_c @ v).transpose(1, 2).reshape(batch, self.num_coarse, dim))

        q_leaf = self.child_q_norm((z_coarse.unsqueeze(2) + self.q_child).view(batch, self.num_queries, dim))
        attn_l = self._attention(q_leaf, k, "q_child_bias")
        z_child = (attn_l @ v).transpose(1, 2).reshape(batch, self.num_coarse, self.branches, dim)

        z_tree = self.leaf_norm((z_coarse.unsqueeze(2) + z_child).view(batch, self.num_queries, dim))
        if self.slot_sigmoid:
            mass = attn_l.sum(dim=-1).mean(dim=1).unsqueeze(-1)
            z_tree = z_tree * (mass / (mass + 4.0))
        leaves = torch.einsum("bqd,qdf->bqf", z_tree, self.leaf_proj_weight) + self.leaf_proj_bias
        return leaves.reshape(batch, self.out_dim)


class HarukaModel(nn.Module):
    def __init__(self, meta: Dict):
        super().__init__()
        self.backbone = timm.create_model(meta["backbone"], pretrained=False, num_classes=0, global_pool="")
        dim = self.backbone.num_features
        self.head_pool = MHAttnPool(
            dim=dim,
            num_heads=next(heads for heads in (16, 12, 8, 4, 2, 1) if dim % heads == 0),
            num_queries=int(meta.get("num_queries", 18)),
            pool_mode=meta.get("pool_mode", "slot_sigmoid"),
        )
        self.head = nn.Linear(self.head_pool.out_dim, int(meta["total_tags"]))

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        return self.head(self.head_pool(self.backbone.forward_features(x)))


class HarukaTagger:
    def __init__(self, device: torch.device, fetch):
        self.device = device
        fetch(REPO, FILES, REVISION)
        weights_path, meta_path = (hf_hub_download(REPO, name, revision=REVISION) for name in FILES)
        with open(meta_path, encoding="utf-8") as handle:
            meta = json.load(handle)
        model = HarukaModel(meta)
        model.load_state_dict(load_file(weights_path), strict=True)
        if device.type == "cuda":
            # Native BF16 needs Ampere+ (SM 8.0+); pre-Ampere GPUs (e.g. GTX 900/1000, V100) stay on FP32.
            self.dtype = torch.bfloat16 if torch.cuda.get_device_capability(device)[0] >= 8 else torch.float32
        else:
            self.dtype = half_dtype(device, torch.bfloat16)
        self.model = model.eval().to(device, self.dtype)
        self.size = int(meta.get("img_size", 448))
        self.mean = torch.tensor(MEAN).view(3, 1, 1)
        self.std = torch.tensor(STD).view(3, 1, 1)
        self.names: List[str] = [meta["idx_to_tag"][str(index)] for index in range(int(meta["total_tags"]))]
        categories = np.asarray([meta["tag_to_category"].get(name, "general") for name in self.names])
        self.rating_idx = np.where(categories == "rating")[0]
        # Series names search like tags, so they join the general ones; artists stay apart.
        self.general_idx = np.where(np.isin(categories, ["general", "copyright"]))[0]
        self.character_idx = np.where(categories == "character")[0]
        self.artist_idx = np.where(categories == "artist")[0]

    def _preprocess(self, image: Image.Image) -> torch.Tensor:
        ratio = min(self.size / image.width, self.size / image.height)
        width, height = max(1, int(image.width * ratio)), max(1, int(image.height * ratio))
        canvas = Image.new("RGB", (self.size, self.size), (255, 255, 255))
        canvas.paste(image.convert("RGB").resize((width, height), Image.Resampling.BICUBIC), ((self.size - width) // 2, (self.size - height) // 2))
        pixels = torch.from_numpy(np.asarray(canvas, dtype=np.float32) / 255.0).permute(2, 0, 1)
        return (pixels - self.mean) / self.std

    def tag(self, image: Image.Image, general_threshold: float, character_threshold: float) -> Dict:
        return self.tag_batch([image], general_threshold, character_threshold)[0]

    @torch.inference_mode()
    def tag_batch(self, images: List[Image.Image], general_threshold: float, character_threshold: float) -> List[Dict]:
        """One result per image, in order; frames run through the model up to BATCH_LIMIT at a time."""
        results: List[Dict] = []
        for start in range(0, len(images), BATCH_LIMIT):
            inputs = torch.stack([self._preprocess(image) for image in images[start:start + BATCH_LIMIT]])
            probs = torch.sigmoid(self.model(inputs.to(self.device, self.dtype)).float()).cpu().numpy()
            results.extend(self._result(row, general_threshold, character_threshold) for row in probs)
        return results

    def _result(self, probs: np.ndarray, general_threshold: float, character_threshold: float) -> Dict:
        def pick(indices: np.ndarray, threshold: Optional[float]) -> Dict[str, float]:
            chosen = indices if threshold is None else indices[probs[indices] > threshold]
            return dict(sorted(((self.names[i], float(probs[i])) for i in chosen), key=lambda item: item[1], reverse=True))

        general = pick(self.general_idx, general_threshold)
        character = pick(self.character_idx, character_threshold)
        caption = ", ".join([*general.keys(), *character.keys()])
        taglist = caption.replace("_", " ").replace("(", "\\(").replace(")", "\\)")
        return {
            "success": True,
            "caption": caption,
            "taglist": taglist,
            "rating": {RATING_KEYS.get(name, name): value for name, value in pick(self.rating_idx, None).items()},
            "general": general,
            "character": character,
            "artist": pick(self.artist_idx, ARTIST_THRESHOLD),
            "model": MODEL_NAME,
            "thresholds": {"general": general_threshold, "character": character_threshold},
        }
