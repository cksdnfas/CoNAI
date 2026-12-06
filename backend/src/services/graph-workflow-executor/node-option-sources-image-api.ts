import { IMAGE_API_DEFAULT_MODELS, IMAGE_API_PROVIDER_LABELS, IMAGE_API_PROVIDERS, type ImageApiProvider } from '@conai/shared'
import { getImageApiModelOptions } from '../imageApi/imageApiProviders'
import type { NodeOption, NodeOptionSource } from './node-option-sources'

/** Both providers' image models, for a node whose provider is linked (known only at run time): each label names its provider. Empty is the provider default. */
async function imageApiModelOptions(): Promise<NodeOption[]> {
  const lists = await Promise.all(IMAGE_API_PROVIDERS.map(async (provider) => (await getImageApiModelOptions(provider))
    .map((model) => ({ value: model.id, label: `${IMAGE_API_PROVIDER_LABELS[provider]} · ${model.label}` }))))
  return [{ value: '', label: '공급자 기본' }, ...lists.flat()]
}

/** One provider's image models; its default is marked, so the empty choice reads "기본: <model>". */
async function providerModelOptions(provider: ImageApiProvider): Promise<NodeOption[]> {
  const defaultId = IMAGE_API_DEFAULT_MODELS[provider][0].id
  return (await getImageApiModelOptions(provider))
    .map((model) => ({ value: model.id, label: model.label, ...(model.id === defaultId ? { is_default: true } : {}) }))
}

export const IMAGE_API_NODE_OPTION_SOURCES: Record<string, NodeOptionSource> = {
  image_api_models: imageApiModelOptions,
  image_api_models_openai: () => providerModelOptions('openai'),
  image_api_models_gemini: () => providerModelOptions('gemini'),
}
