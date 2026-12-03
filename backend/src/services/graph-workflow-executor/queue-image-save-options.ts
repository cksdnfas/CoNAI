import { settingsService } from '../settingsService'
import { type ExecutionContext } from './shared'

/** Save options for images a run's nodes send to the generation queue; undefined when nothing differs from the queue defaults. */
export function buildQueueImageSaveOptions(context: Pick<ExecutionContext, 'fileName'>) {
  const imageSaveSettings = settingsService.loadSettings().imageSave
  const options = {
    ...(imageSaveSettings.applyToWorkflowOutputs
      ? {
          format: imageSaveSettings.defaultFormat,
          quality: imageSaveSettings.quality,
          resizeEnabled: imageSaveSettings.resizeEnabled,
          maxPixels: imageSaveSettings.maxPixels,
        }
      : {}),
    ...(context.fileName ? { fileName: context.fileName } : {}),
  }

  return Object.keys(options).length > 0 ? options : undefined
}
