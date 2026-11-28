import { Suspense, type FC } from 'react';
import { ListIcon, ShieldCheckIcon } from '@phosphor-icons/react';
import { Outlet } from 'react-router';
import { Button } from '@conservationtv/ui/components/button';
import { ScrollArea } from '@conservationtv/ui/components/scroll-area';
import { SidebarProvider } from '@conservationtv/ui/components/sidebar';
import { Spinner } from '@conservationtv/ui/components/spinner';
import { useSidebar } from '@conservationtv/ui/hooks/use-sidebar';

import { AdminIdentity, AdminSidebar } from '@/components/admin-sidebar';

/**
 * Every admin page: the sidebar beside it, in a pane framed on the canvas as the studio's are. On a phone the sidebar is
 * a sheet instead, slid out from a bar above the page that also says who is signed in.
 */
const AdminLayout: FC = () => {
  return (
    <div className="flex h-dvh overflow-hidden bg-linear-to-b from-custom-canvas-top to-custom-canvas-bottom md:p-1.5">
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background md:rounded-lg md:border md:border-border md:shadow-[0_0_12px_0_var(--custom-surface-shadow)]">
        <SidebarProvider
          className="min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row"
          style={{ '--sidebar-width': '13rem' }}
        >
          <AdminBar />
          <AdminSidebar />
          <ScrollArea role="region" aria-label="Page content" className="min-h-0 min-w-0 flex-1 overflow-hidden">
            {/* The sidebar stays while a page's queries load. */}
            <Suspense fallback={<Spinner className="m-10 size-5 text-muted-foreground" />}>
              <Outlet />
            </Suspense>
          </ScrollArea>
        </SidebarProvider>
      </main>
    </div>
  );
};

export default AdminLayout;

/** The bar across the top of a phone's screen, where the sidebar doesn't fit: it slides the sidebar out. */
const AdminBar: FC = () => {
  const sidebar = useSidebar();
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border bg-background px-2 md:hidden">
      <Button
        variant="ghost"
        size="icon"
        className="size-9"
        aria-expanded={sidebar.openMobile}
        aria-label="Open navigation"
        onClick={() => sidebar.setOpenMobile(true)}
      >
        <ListIcon className="size-5" />
      </Button>
      <ShieldCheckIcon className="size-4 text-custom-text-secondary" aria-hidden="true" />
      <span className="text-custom-13 font-medium">Gatekeeper admin</span>
      <div className="ml-auto min-w-0">
        <Suspense fallback={null}>
          <AdminIdentity />
        </Suspense>
      </div>
    </header>
  );
};
