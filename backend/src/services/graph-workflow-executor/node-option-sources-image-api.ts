import { IMAGE_API_PROVIDER_LABELS, IMAGE_API_PROVIDERS } from '@conai/shared'
import { getImageApiModelOptions } from '../imageApi/imageApiProviders'
import type { NodeOption, NodeOptionSource } from './node-option-sources'

/** Both providers' image models: a list cannot see the node's provider, so each label names it. Empty is the provider default. */
async function imageApiModelOptions(): Promise<NodeOption[]> {
  const lists = await Promise.all(IMAGE_API_PROVIDERS.map(async (provider) => (await getImageApiModelOptions(provider))
    .map((model) => ({ value: model.id, label: `${IMAGE_API_PROVIDER_LABELS[provider]} · ${model.label}` }))))
  return [{ value: '', label: '공급자 기본' }, ...lists.flat()]
}

export const IMAGE_API_NODE_OPTION_SOURCES: Record<string, NodeOptionSource> = {
  image_api_models: imageApiModelOptions,
}
