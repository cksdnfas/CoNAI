import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { SETTINGS_ROW_BY_ID } from '@conai/shared'
import { Button } from '@/components/ui/button'
import { SettingRow } from '@/components/ui/setting-row'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { registerTranslationCatalog, useI18n } from '@/i18n'
import { imageGenerationCatalog } from '@/i18n/resources/image-generation'
import { getNaiUserData } from '@/lib/api-image-generation-nai'
import { getGenerationComfyUIServers } from '@/lib/api-image-generation-workflows'
import { ComfyServerListSection } from '@/features/image-generation/components/comfy-home-sections'
import { NaiAuthModal } from '@/features/image-generation/components/nai-auth-modal'
import { NaiToolbarStatus } from '@/features/image-generation/components/nai-generation-panel-sections'
import { useNaiAuthController } from '@/features/image-generation/components/use-nai-auth-controller'
import { ComfyServerRegistrationModal } from '@/features/image-generation/components/comfy-server-registration-modal'
import { useComfyServerController } from '@/features/image-generation/components/use-comfy-server-controller'
import { SettingsGroup } from './settings-navigation'
import { SettingsRowsSkeleton } from './settings-rows'

registerTranslationCatalog(imageGenerationCatalog)

/**
 * The generation screen's controllers and editors remain the only implementation of connection changes. `comfyExtra`
 * joins the ComfyUI group (the helper custom node download).
 */
export function GenerationConnections({ comfyExtra }: { comfyExtra?: ReactNode }) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  // Same cache as the generation screen, so a token connected here shows there at once.
  const naiQuery = useQuery({ queryKey: ['image-generation-nai-user'], queryFn: getNaiUserData, retry: false })
  const nai = useNaiAuthController({ refetchUserData: naiQuery.refetch, showSnackbar })
  const serversQuery = useQuery({ queryKey: ['generation-comfyui-servers', false], queryFn: () => getGenerationComfyUIServers(false) })
  const servers = serversQuery.data ?? []
  const comfy = useComfyServerController({ servers, activeServers: servers.filter((server) => server.is_active !== false), refetchServers: serversQuery.refetch, showSnackbar })
  return <>
    <SettingsGroup id="nai" title={t(SETTINGS_ROW_BY_ID['generation.nai'].label)}>
      <SettingRow data-setting-id="generation.nai" label={t({ ko: 'API 토큰', en: 'API token' })}>
        <NaiToolbarStatus
          connected={naiQuery.data?.connected === true}
          tierName={naiQuery.data?.subscription.tierName}
          anlasBalance={naiQuery.data?.anlasBalance}
          opusRemainingPercent={naiQuery.data?.opusRemainingPercent}
        />
        <Button size="sm" variant="secondary" onClick={() => nai.setIsAuthModalOpen(true)}>{t({ ko: '토큰 연결', en: 'Connect token' })}</Button>
      </SettingRow>
      <NaiAuthModal open={nai.isAuthModalOpen} isSubmitting={nai.isLoggingIn} token={nai.tokenInput} connectionHint={nai.connectionHint} showStatusHint={naiQuery.isError} onClose={() => nai.setIsAuthModalOpen(false)} onTokenChange={nai.setTokenInput} onSubmit={() => void nai.handleSubmit()} />
    </SettingsGroup>
    <SettingsGroup id="comfyui" title="ComfyUI">
      <div data-setting-id="generation.comfyui">
        {serversQuery.isPending ? <SettingsRowsSkeleton rows={2} /> : (
          <ComfyServerListSection
            servers={servers}
            serverTests={comfy.comfyServerTests}
            onOpenCreateServer={comfy.handleOpenCreateServer}
            onEditServer={comfy.handleEditServer}
            onDeleteServer={(serverId) => void comfy.handleDeleteServer(serverId)}
            onTestServer={(serverId) => void comfy.handleTestComfyServer(serverId)}
            onToggleServerActive={(serverId, isActive) => void comfy.handleToggleComfyServerActive(serverId, isActive)}
          />
        )}
        {serversQuery.isError ? <p role="alert" className="text-sm text-destructive">{serversQuery.error.message}</p> : null}
      </div>
      {comfyExtra}
      <ComfyServerRegistrationModal open={comfy.isServerModalOpen} form={comfy.comfyServerForm} mode={comfy.editingServerId === null ? 'create' : 'edit'} isSubmitting={comfy.isComfyServerSubmitting} onClose={comfy.handleCloseServerModal} onReset={comfy.resetComfyServerEditor} onFieldChange={comfy.handleComfyServerFieldChange} onSubmit={() => void comfy.handleSubmitComfyServer()} />
    </SettingsGroup>
  </>
}
