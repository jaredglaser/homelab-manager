import { HeadContent, Outlet, Scripts, createRootRoute, rootRouteId, useRouterState } from '@tanstack/react-router'
import { QueryClientProvider } from '@tanstack/react-query'
import { createIsomorphicFn } from '@tanstack/react-start'
import { lazy } from 'react'
import AppShell from '@/components/AppShell'
import SettingProblemsPage from '@/components/SettingProblemsPage'
import { ErrorBoundary } from '@/components/shared/ErrorBoundary'
import { IS_MOCK_ENABLED } from '@/lib/constants/mock'
import { settingProblems } from '@/lib/config/setting-problems'
import { queryClient } from '@/lib/query-client'

import '../App.css'
import '@fontsource/inter/index.css'
import '@fontsource/inter/600.css'
import '@fontsource/inter/700.css'

// Skip the devtools when MSW is on (demo / e2e): they are dev-only debug UI and
// their lazy chunk races Vite's mock-triggered dep re-optimization, surfacing as
// a spurious "failed to load module" error in the app under test.
const SHOW_DEVTOOLS = import.meta.env.DEV && !IS_MOCK_ENABLED

const TanStackDevtools = SHOW_DEVTOOLS
  ? lazy(() =>
      import('@tanstack/react-devtools').then(mod => ({
        default: mod.TanStackDevtools,
      }))
    )
  : () => null

const TanStackRouterDevtoolsPanel = SHOW_DEVTOOLS
  ? lazy(() =>
      import('@tanstack/react-router-devtools').then(mod => ({
        default: mod.TanStackRouterDevtoolsPanel,
      }))
    )
  : () => null

export const Route = createRootRoute({
  ssr: false,
  head: () => ({
    meta: [
      {
        charSet: 'utf-8',
      },
      {
        // Over plain HTTP the CSRF check knows the app's own reads only by their Referer, which a proxy's no-referrer policy would strip.
        name: 'referrer',
        content: 'same-origin',
      },
      {
        name: 'viewport',
        content: 'initial-scale=1, width=device-width, viewport-fit=cover, interactive-widget=resizes-content',
      },
      {
        title: 'Homelab Manager',
      },
    ],
    links: [
      {
        rel: 'icon',
        href: `${import.meta.env.BASE_URL}favicon.ico`,
      },
    ],
  }),

  component: RootLayout,
  shellComponent: RootDocument,
})

const AUTH_PAGES = ['/login', '/denied', '/sign-in-window'];

function RootLayout() {
  const isAuthPage = useRouterState({
    select: ({ matches, location }) => {
      // A navigation changes the location first and the page in the Outlet later. Following the location would take the shell away from a page that is still shown.
      const shownRoute = matches.at(-1)?.routeId ?? rootRouteId;
      return AUTH_PAGES.includes(shownRoute === rootRouteId ? location.pathname : shownRoute);
    },
  });

  if (isAuthPage) {
    return <Outlet />;
  }

  return (
    // AppShell's own provider sits below it; without this, hooks it mounts above (useSettingsSync) throw No QueryClient during prerender.
    <QueryClientProvider client={queryClient}>
      <AppShell>
        <ErrorBoundary name="root">
          <Outlet />
        </ErrorBoundary>
      </AppShell>
    </QueryClientProvider>
  );
}

const problemsOnServer = createIsomorphicFn()
  .server(() => settingProblems())
  .client((): string[] => [])

function RootDocument({ children }: Readonly<{ children: React.ReactNode }>) {
  const problems = problemsOnServer()
  return (
    // suppressHydrationWarning: the pre-paint script below sets data-color-scheme
    // on <html> before React hydrates the static shell (which has no such
    // attribute), so the attribute mismatch on this element is intentional.
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Set the color scheme before first paint to avoid a light/dark flash.
            Mirrors the default and legacy-key logic in useColorMode. */}
        <script
          dangerouslySetInnerHTML={{
            __html:
              "(function(){try{var m=localStorage.getItem('color-scheme')||localStorage.getItem('mui-mode');if(m!=='light'&&m!=='dark')m='dark';document.documentElement.setAttribute('data-color-scheme',m);}catch(e){document.documentElement.setAttribute('data-color-scheme','dark');}})();",
          }}
        />
        <HeadContent />
      </head>
      {problems.length > 0 ? (
        // Without <Scripts />, so that the browser never starts the app, which cannot work.
        <body>
          <SettingProblemsPage problems={problems} />
        </body>
      ) : (
        <body>
          {children}
          {SHOW_DEVTOOLS && (
            <TanStackDevtools
              config={{
                position: 'bottom-right',
              }}
              plugins={[
                {
                  name: 'Tanstack Router',
                  render: <TanStackRouterDevtoolsPanel />,
                },
              ]}
            />
          )}
          <Scripts />
        </body>
      )}
    </html>
  )
}
