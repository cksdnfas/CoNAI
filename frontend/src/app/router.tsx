import { Navigate, createHashRouter, useLocation, useSearchParams, type RouteObject } from 'react-router-dom'
import { RouteErrorBoundary } from '@/app/route-error-boundary'
import { trackHashHistory } from '@/components/ui/use-overlay-back-close'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { ProtectedAppShell } from '@/features/auth/protected-app-shell'
import { RequireAuthPermission } from '@/features/auth/require-auth-permission'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { audioLibraryPath } from '@/features/audio/audio-library-location'
import { resolveChatWorkspaceLegacyLocation, resolveSettingsLocation } from '@/features/settings/settings-tabs'
import {
  AccessOverviewRoute,
  CharacterLibraryRoute,
  CodexChatRoute,
  GroupRoute,
  HomeRoute,
  ImageDetailRoute,
  ImageGenerationRoute,
  ImageMetadataEditRoute,
  LoginRoute,
  PublicWorkflowRoute,
  WildcardRoute,
  NotFoundRoute,
  PromptRoute,
  RouteFallback,
  SettingsRoute,
  FilesRoute,
  SpriteRoute,
  AudioRoute,
  PostsRoute,
  UploadRoute,
  WallpaperEditorRoute,
  WallpaperRuntimeRoute,
} from '@/app/lazy-routes'

/** Move legacy pathname-based wallpaper links into the hash router before it reads location. */
function normalizeLegacyWallpaperRuntimeLocation() {
  if (window.location.pathname !== '/wallpaper/runtime' || window.location.hash) {
    return
  }

  window.history.replaceState(
    window.history.state,
    '',
    `/#/wallpaper/runtime${window.location.search}`,
  )
}

normalizeLegacyWallpaperRuntimeLocation()

function ChatLegacyRedirect() {
  const { pathname, search } = useLocation()
  return <Navigate to={resolveChatWorkspaceLegacyLocation(pathname, new URLSearchParams(search)) ?? '/chat'} replace />
}

/**
 * Old settings addresses of screens that moved to a page of their own (내 설정, plugin management) open that page, which
 * asks for its own permission. With the settings permission the settings page moves on itself, so its unsaved changes
 * are asked about first.
 */
function SettingsAccess() {
  const [params] = useSearchParams()
  const permissionKeys = useAuthStatusQuery().data?.permissionKeys
  const destination = hasAuthPermission(permissionKeys, 'page.settings.view') ? null : resolveSettingsLocation(params)
  if (destination && !destination.startsWith('/settings')) return <Navigate to={destination} replace />
  return <RequireAuthPermission permissionKey="page.settings.view"><SettingsRoute /></RequireAuthPermission>
}

/** Old bookmarks now open through the audio page's own route guard. */
function FilesAccess() {
  const [params] = useSearchParams()
  if (params.get('view') === 'audio') return <Navigate to={audioLibraryPath(params.get('folder'))} replace />
  return <RequireAuthPermission permissionKey="page.files.view"><FilesRoute /></RequireAuthPermission>
}

/**
 * Dev-only routes. `import.meta.env.DEV` is replaced with `false` in production builds, so the branch (and the
 * dynamic import inside it) is dropped and the catalog chunk is never emitted.
 */
const devRoutes: RouteObject[] = import.meta.env.DEV
  ? [
      {
        path: '/dev/ui',
        HydrateFallback: RouteFallback,
        lazy: async () => {
          const module = await import('@/features/dev-ui-catalog/ui-catalog-page')
          return { Component: module.UiCatalogPage }
        },
        errorElement: <RouteErrorBoundary />,
      },
    ]
  : []

export const appRouter = createHashRouter([
  ...devRoutes,
  {
    path: '/login',
    element: <LoginRoute />,
    errorElement: <RouteErrorBoundary />,
  },
  {
    // Outside the app shell: a runtime key (`k`) opens it in logged-out kiosk browsers such as Lively.
    path: '/wallpaper/runtime',
    element: <WallpaperRuntimeRoute />,
    errorElement: <RouteErrorBoundary />,
  },
  {
    path: '/',
    element: <ProtectedAppShell />,
    HydrateFallback: RouteFallback,
    errorElement: <RouteErrorBoundary />,
    children: [
      {
        path: 'extensions',
        lazy: async () => {
          const { PluginsPage } = await import('@/features/plugins/plugins-page')
          return { Component: () => <RequireAuthPermission permissionKey="page.extensions.view"><PluginsPage /></RequireAuthPermission> }
        },
      },
      {
        path: 'ext/:pluginId/:pageId',
        lazy: async () => {
          const { PluginPage } = await import('@/features/plugins/plugin-page')
          return { Component: () => <RequireAuthPermission permissionKey="page.extensions.view"><PluginPage /></RequireAuthPermission> }
        },
      },
      {
        path: 'access',
        element: <AccessOverviewRoute />,
      },
      {
        index: true,
        element: <HomeRoute />,
      },
      {
        path: 'groups',
        element: <RequireAuthPermission permissionKey="page.groups.view"><GroupRoute /></RequireAuthPermission>,
      },
      {
        path: 'groups/:groupId',
        element: <RequireAuthPermission permissionKey="page.groups.view"><GroupRoute /></RequireAuthPermission>,
      },
      {
        // The generation area's one row of screens (GenerationAreaLayout): the generation page, characters, prompts and wildcards.
        lazy: async () => {
          const { GenerationAreaLayout } = await import('@/features/image-generation/generation-area-layout')
          return { Component: GenerationAreaLayout }
        },
        children: [
          { path: 'generation', element: <RequireAuthPermission permissionKey="page.generation.view"><ImageGenerationRoute /></RequireAuthPermission> },
          { path: 'prompts', element: <RequireAuthPermission permissionKey="page.prompts.view"><PromptRoute /></RequireAuthPermission> },
          { path: 'wildcards', element: <RequireAuthPermission permissionKey="page.wildcards.view"><WildcardRoute /></RequireAuthPermission> },
          { path: 'characters', element: <RequireAuthPermission permissionKey="page.characters.view"><CharacterLibraryRoute /></RequireAuthPermission> },
        ],
      },
      {
        path: 'audio',
        element: <RequireAuthPermission permissionKey="page.audio.view"><AudioRoute /></RequireAuthPermission>,
      },
      {
        path: 'posts',
        element: <RequireAuthPermission permissionKey="page.posts.view"><PostsRoute /></RequireAuthPermission>,
      },
      {
        path: 'sprite',
        element: <RequireAuthPermission permissionKey="page.sprite.view"><SpriteRoute /></RequireAuthPermission>,
      },
      {
        // The chat's one row of screens (ChatWorkspaceLayout): the conversations at /chat, what they draw on under it.
        path: 'chat',
        lazy: async () => {
          const { ChatWorkspaceLayout } = await import('@/features/codex-chat/chat-workspace')
          return { Component: ChatWorkspaceLayout }
        },
        children: [
          { index: true, element: <CodexChatRoute /> },
          { path: 'mine', lazy: async () => ({ Component: (await import('@/features/codex-chat/chat-workspace-screens')).ChatMineScreen }) },
          {
            // Profiles, resources and routines stay with the administrator.
            lazy: async () => {
              const { ChatAdminGuard } = await import('@/features/codex-chat/chat-workspace')
              return { Component: ChatAdminGuard }
            },
            children: [
              { path: 'profiles', lazy: async () => ({ Component: (await import('@/features/codex-chat/chat-workspace-screens')).ChatProfilesScreen }) },
              { path: 'resources', lazy: async () => ({ Component: (await import('@/features/codex-chat/chat-workspace-screens')).ChatResourcesScreen }) },
              { path: 'routines', lazy: async () => ({ Component: (await import('@/features/codex-chat/chat-workspace-screens')).ChatRoutinesScreen }) },
            ],
          },
        ],
      },
      // The AI connections and the judge log moved into Settings: the old chat addresses lead there.
      { path: 'chat/llm', element: <ChatLegacyRedirect /> },
      { path: 'chat/judge', element: <ChatLegacyRedirect /> },
      {
        path: 'public/workflows/:slug',
        element: <PublicWorkflowRoute />,
      },
      {
        // A page an administrator shared: any signed-in account opens it; the server checks the share on every call.
        path: 'public/ext/:pluginId/:pageId',
        lazy: async () => {
          const { PluginPage } = await import('@/features/plugins/plugin-page')
          return { Component: PluginPage }
        },
      },
      {
        path: 'graph',
        element: <Navigate to="/generation?tab=workflows" replace />,
      },
      {
        path: 'images/:compositeHash',
        element: <RequireAuthPermission permissionKey="page.image-detail.view"><ImageDetailRoute /></RequireAuthPermission>,
      },
      {
        path: 'images/:compositeHash/metadata',
        element: <RequireAuthPermission permissionKey="page.metadata-editor.view"><ImageMetadataEditRoute /></RequireAuthPermission>,
      },
      {
        path: 'upload',
        element: <RequireAuthPermission permissionKey="page.upload.view"><UploadRoute /></RequireAuthPermission>,
      },
      {
        path: 'files',
        element: <FilesAccess />,
      },
      {
        path: 'settings',
        element: <SettingsAccess />,
      },
      {
        path: 'wallpaper',
        element: <RequireAuthPermission permissionKey="page.wallpaper.view"><WallpaperEditorRoute /></RequireAuthPermission>,
      },
      {
        path: '*',
        element: <NotFoundRoute />,
      },
    ],
  },
])

trackHashHistory(appRouter)
