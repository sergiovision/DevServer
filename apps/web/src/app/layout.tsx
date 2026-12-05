import type { Metadata } from 'next';
import './globals.css';
// Order matters: cockpit tokens override globals, and the Aqua skin builds on
// both.
import './cockpit.css';
import './snowleopard.css';
import { AppShell } from '@/components/AppShell';
import { ThemeProvider } from '@/components/ThemeProvider';
import { NotificationProvider } from '@/components/NotificationProvider';
import { AssistantProvider } from '@/components/AssistantProvider';

export function generateMetadata(): Metadata {
  const host = process.env.NEXT_PUBLIC_HOSTNAME || 'unknown';
  const user = process.env.NEXT_PUBLIC_USER || 'unknown';
  return {
    title: `Devserver on ${host}(${user}) - Dashboard`,
    description: 'Real-time dashboard for managing autonomous coding agents',
  };
}

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" data-coreui-theme="light">
      <head>
        {process.env.NODE_ENV !== 'production' && (
          <script
            dangerouslySetInnerHTML={{
              __html: `(()=>{const o=console.log;console.log=function(){if(typeof arguments[0]==='string'&&arguments[0].indexOf('[Fast Refresh]')===0)return;return o.apply(this,arguments);};})();`,
            }}
          />
        )}
      </head>
      <body>
        <ThemeProvider>
          <NotificationProvider>
            {/* Wraps AppShell so any page can register what it is showing and
                the Ask Agent panel can answer about it. */}
            <AssistantProvider>
              <AppShell>{children}</AppShell>
            </AssistantProvider>
          </NotificationProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
