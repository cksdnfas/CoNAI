import fs from 'fs';
import path from 'path';
import { runtimePaths } from '../config/runtimePaths';
import {
  AiRuntimeSettings,
  AppSettings,
  EmbeddingSettings,
  FileNamingSettings,
  GenerationThrottleSettings,
  GeneralSettings,
  TaggerSettings,
  KaloscopeSettings,
  SimilaritySettings,
  AppearanceSettings,
  LlmPresetRecord,
  LlmSettings,
  MetadataExtractionSettings,
  ThumbnailSettings,
  VideoOptimizationSettings,
  TaggerModel,
  TaggerModelInfo,
  SupportedLanguage,
} from '@conai/shared';
import { cleanupUnusedAppearanceFontFiles } from './appearanceFontAssetService';
import { applyAppTimeZone } from './appTimeZone';
import { withBuiltinLlmPresets } from './llmBuiltinPresets';
import {
  SETTINGS_FILE_PATH,
  getDefaultSettingsFromEnvironment,
  hasMissingSettingsFields,
  mergeLoadedSettingsWithDefaults,
  normalizeLlmSettings,
  readRawSettingsFile,
  writeSettingsFile,
} from './settingsServiceStorage';
import {
  applyAiRuntimeSettingsUpdate,
  applyEmbeddingSettingsUpdate,
  applyAppearanceSettingsUpdate,
  applyFileNamingSettingsUpdate,
  applyGenerationThrottleSettingsUpdate,
  applyGeneralSettingsUpdate,
  applyImageSaveSettingsUpdate,
  applyKaloscopeSettingsUpdate,
  applyLlmSettingsUpdate,
  applyMetadataSettingsUpdate,
  applySimilaritySettingsUpdate,
  applyTaggerSettingsUpdate,
  applyThumbnailSettingsUpdate,
  applyVideoOptimizationSettingsUpdate,
} from './settingsServiceUpdates';

const MODEL_REPO_MAP: Record<TaggerModel, string> = {
  haruka: 'KaraKaraWitch/haruka-tagger',
  vit: 'SmilingWolf/wd-vit-tagger-v3',
  swinv2: 'SmilingWolf/wd-swinv2-tagger-v3',
  convnext: 'SmilingWolf/wd-convnext-tagger-v3',
  'pixai-v1': 'pixai-labs/pixai-tagger-v1.0',
};

const MODEL_INFO: Record<TaggerModel, Omit<TaggerModelInfo, 'name' | 'downloaded' | 'available'>> = {
  haruka: {
    group: 'haruka',
    label: 'Haruka Base',
    description: 'CPU·GPU 지원 — 2026 최신 캐릭터·작품·작가 포함 (기본 권장)',
    trainingCutoff: '2026-11',
    tagCount: 98782,
    downloadSize: '~785 MB',
    vramEstimate: '~0.5 GB',
    ramEstimate: '~0.5–0.9 GB',
    recommended: true,
    supportsThresholdSliders: true,
  },
  'pixai-v1': {
    group: 'pixai',
    label: 'PixAI v1.0',
    description: 'CUDA GPU 전용(CPU 불가) — 1008px 고해상도·작품·작가·메타 태그, 자체 임계값 사용',
    trainingCutoff: '2026-05',
    tagCount: 30877,
    downloadSize: '~1.9 GB',
    vramEstimate: '~1.5–2.0 GB',
    supportsThresholdSliders: false,
    requiresGpu: true,
  },
  vit: {
    group: 'wd-v3',
    label: 'WD ViT v3',
    description: 'CPU·GPU 지원 — 가장 가볍고 빠름 (2024 WD v3)',
    trainingCutoff: '2024-03',
    tagCount: 10861,
    downloadSize: '~360 MB',
    vramEstimate: '~0.3 GB',
    ramEstimate: '~0.25–0.45 GB',
    supportsThresholdSliders: true,
  },
  swinv2: {
    group: 'wd-v3',
    label: 'WD SwinV2 v3',
    description: 'CPU·GPU 지원 — WD v3 중 높은 정확도',
    trainingCutoff: '2024-03',
    tagCount: 10861,
    downloadSize: '~375 MB',
    vramEstimate: '~0.4 GB',
    ramEstimate: '~0.25–0.45 GB',
    supportsThresholdSliders: true,
  },
  convnext: {
    group: 'wd-v3',
    label: 'WD ConvNeXt v3',
    description: 'CPU·GPU 지원 — 빠른 처리 속도',
    trainingCutoff: '2024-03',
    tagCount: 10861,
    downloadSize: '~375 MB',
    vramEstimate: '~0.35 GB',
    ramEstimate: '~0.25–0.45 GB',
    supportsThresholdSliders: true,
  },
};

class SettingsService {
  private settings: AppSettings | null = null;

  /**
   * Get default settings from environment variables
   */
  getDefaultSettings(): AppSettings {
    return getDefaultSettingsFromEnvironment();
  }

  /**
   * Load settings from file or create default
   */
  loadSettings(): AppSettings {
    if (this.settings) {
      return this.settings;
    }

    try {
      if (fs.existsSync(SETTINGS_FILE_PATH)) {
        const fileContent = fs.readFileSync(SETTINGS_FILE_PATH, 'utf-8');
        const loadedSettings = JSON.parse(fileContent);

        // Merge with defaults to ensure all new fields are present
        // User settings take precedence over defaults
        const defaults = this.getDefaultSettings();
        this.settings = mergeLoadedSettingsWithDefaults(loadedSettings, defaults);

        // Check for missing fields only (not field order differences)
        const needsMigration = hasMissingSettingsFields(loadedSettings, defaults);
        if (needsMigration) {
          console.warn('[SettingsService] Settings schema updated, writing missing defaults once');
          this.saveSettings(this.settings);
        }
      } else {
        this.settings = this.getDefaultSettings();
        this.saveSettings(this.settings);
        console.log('[SettingsService] Created default settings file');
      }
    } catch (error) {
      console.error('[SettingsService] Error loading settings:', error);
      this.settings = this.getDefaultSettings();
    }

    // Starter LLM presets join the user's list once (they stay the user's to edit or delete).
    const seededLlm = this.settings ? withBuiltinLlmPresets(this.settings.llm) : null;
    if (this.settings && seededLlm) {
      this.saveSettings({ ...this.settings, llm: seededLlm });
    }

    // The first read sets the app time zone, before anything names a file or folder by date.
    applyAppTimeZone(this.settings!.general.timeZone);

    // TypeScript guard: this.settings should never be null at this point
    return this.settings!;
  }

  /**
   * Save settings to file
   */
  saveSettings(settings: AppSettings): void {
    try {
      writeSettingsFile(settings);
      this.settings = settings;
      applyAppTimeZone(settings.general.timeZone);
    } catch (error) {
      console.error('[SettingsService] Error saving settings:', error);
      throw new Error('Failed to save settings');
    }
  }

  /**
   * Update general settings
   */
  updateGeneralSettings(generalSettings: Partial<GeneralSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyGeneralSettingsUpdate(currentSettings, generalSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /** Update AI runtime settings (Python source, custom path, preferred torch build). */
  updateAiRuntimeSettings(aiRuntimeSettings: Partial<AiRuntimeSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyAiRuntimeSettingsUpdate(currentSettings, aiRuntimeSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /** Update text embedding settings. */
  updateEmbeddingSettings(embeddingSettings: Partial<EmbeddingSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyEmbeddingSettingsUpdate(currentSettings, embeddingSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update tagger settings
   */
  updateTaggerSettings(taggerSettings: Partial<TaggerSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyTaggerSettingsUpdate(currentSettings, taggerSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update kaloscope settings
   */
  updateKaloscopeSettings(kaloscopeSettings: Partial<KaloscopeSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyKaloscopeSettingsUpdate(currentSettings, kaloscopeSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update similarity settings
   */
  updateSimilaritySettings(similaritySettings: Partial<SimilaritySettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applySimilaritySettingsUpdate(currentSettings, similaritySettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update appearance settings
   */
  updateAppearanceSettings(appearanceSettings: Partial<AppearanceSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyAppearanceSettingsUpdate(currentSettings, appearanceSettings);
    this.saveSettings(updatedSettings);
    cleanupUnusedAppearanceFontFiles(updatedSettings.appearance);
    return updatedSettings;
  }

  /**
   * Update metadata extraction settings
   */
  updateMetadataSettings(metadataSettings: Partial<MetadataExtractionSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyMetadataSettingsUpdate(currentSettings, metadataSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update thumbnail settings
   */
  updateThumbnailSettings(thumbnailSettings: Partial<ThumbnailSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyThumbnailSettingsUpdate(currentSettings, thumbnailSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update image save settings
   */
  updateImageSaveSettings(imageSaveSettings: Partial<AppSettings['imageSave']>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyImageSaveSettingsUpdate(currentSettings, imageSaveSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update stored file name patterns
   */
  updateFileNamingSettings(fileNamingSettings: Partial<FileNamingSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyFileNamingSettingsUpdate(currentSettings, fileNamingSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update generation throttle settings
   */
  updateGenerationThrottleSettings(generationThrottleSettings: Partial<GenerationThrottleSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyGenerationThrottleSettingsUpdate(currentSettings, generationThrottleSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update video optimization settings
   */
  updateVideoOptimizationSettings(videoOptimizationSettings: Partial<VideoOptimizationSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const updatedSettings = applyVideoOptimizationSettingsUpdate(currentSettings, videoOptimizationSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Update LLM settings
   */
  updateLlmSettings(llmSettings: Partial<LlmSettings>): AppSettings {
    const currentSettings = this.loadSettings();
    const normalizedSettings = normalizeLlmSettings({
      ...currentSettings.llm,
      ...llmSettings,
    });
    const updatedSettings = applyLlmSettingsUpdate(currentSettings, normalizedSettings);
    this.saveSettings(updatedSettings);
    return updatedSettings;
  }

  /**
   * Get LLM preset options for node/editor dropdowns
   */
  getLlmPresetOptions(): LlmSettings {
    const { llm } = this.loadSettings();
    return {
      systemPromptPresets: [...llm.systemPromptPresets],
      promptPresets: [...llm.promptPresets],
      structuredOutputJsonPresets: [...llm.structuredOutputJsonPresets],
    };
  }

  /**
   * Find one LLM preset by kind and name
   */
  findLlmPresetByName(kind: 'systemPromptPresets' | 'promptPresets' | 'structuredOutputJsonPresets', name: string): LlmPresetRecord | null {
    const normalizedName = name.trim().toLowerCase();
    if (!normalizedName) {
      return null;
    }

    return this.loadSettings().llm[kind].find((preset) => preset.name.trim().toLowerCase() === normalizedName) ?? null;
  }

  /**
   * Check if a model is downloaded
   * Improved: Check for actual model files in snapshots directory
   */
  isModelDownloaded(model: TaggerModel): boolean {
    const repoId = MODEL_REPO_MAP[model];
    const modelDirName = `models--${repoId.replace('/', '--')}`;

    // Try both possible cache structures:
    // 1. modelsDir/models--org--name (direct)
    // 2. modelsDir/hub/models--org--name (nested)
    const possiblePaths = [
      path.join(runtimePaths.modelsDir, modelDirName),
      path.join(runtimePaths.modelsDir, 'hub', modelDirName),
    ];

    for (const modelBasePath of possiblePaths) {
      // Check if base directory exists
      if (!fs.existsSync(modelBasePath)) {
        continue;
      }

      console.log(`[SettingsService] Checking model ${model} at: ${modelBasePath}`);

      // Check for snapshots directory
      const snapshotsPath = path.join(modelBasePath, 'snapshots');
      if (!fs.existsSync(snapshotsPath)) {
        console.log(`[SettingsService] No snapshots directory found for ${model}`);
        continue;
      }

      // Check if there's any snapshot with model files
      try {
        const snapshots = fs.readdirSync(snapshotsPath);
        console.log(`[SettingsService] Found ${snapshots.length} snapshots for ${model}`);

        if (snapshots.length === 0) {
          continue;
        }

        // Check if at least one snapshot has model files (.safetensors, .bin, .csv, etc.)
        for (const snapshot of snapshots) {
          const snapshotPath = path.join(snapshotsPath, snapshot);
          if (fs.statSync(snapshotPath).isDirectory()) {
            const files = fs.readdirSync(snapshotPath);
            console.log(`[SettingsService] Snapshot ${snapshot} has ${files.length} files`);

            // Look for model files (safetensors, bin) or CSV files (for tags)
            const hasModelFiles = files.some(f =>
              f.endsWith('.safetensors') ||
              f.endsWith('.bin') ||
              f.endsWith('.csv') ||
              f === 'selected_tags.csv'
            );

            if (hasModelFiles) {
              console.log(`[SettingsService] Model ${model} is downloaded at ${modelBasePath}`);
              return true;
            }
          }
        }
      } catch (error) {
        console.error(`[SettingsService] Error checking model ${model} at ${modelBasePath}:`, error);
        continue;
      }
    }

    console.log(`[SettingsService] Model ${model} not found in any cache location`);
    return false;
  }

  /**
   * Get list of available models with download status
   */
  getModelsList(): TaggerModelInfo[] {
    const models: TaggerModel[] = ['haruka', 'pixai-v1', 'vit', 'swinv2', 'convnext'];

    return models.map(model => ({
      name: model,
      ...MODEL_INFO[model],
      downloaded: this.isModelDownloaded(model),
    }));
  }

}

// Export singleton instance
export const settingsService = new SettingsService();
