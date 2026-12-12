import type { FC } from 'react';
import { CloudSlashIcon, ListIcon, SignInIcon, SquaresFourIcon, UserCircleGearIcon } from '@phosphor-icons/react';
import { motion, type Transition } from 'motion/react';
import { Link, NavLink } from 'react-router';
import { Button } from '@conservationtv/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@conservationtv/ui/components/dropdown-menu';
import { Separator } from '@conservationtv/ui/components/separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@conservationtv/ui/components/tooltip';
import { cn } from '@conservationtv/ui/lib/utils';

import { BrandLockup, BrandName } from '@conservationtv/ui/brand/brand-lockup';
import { BrandMark } from '@conservationtv/ui/brand/brand-mark';
import { PinIcon } from '@/components/app/pins';
import { useAccountMenu } from '@/hooks/use-account-menu';
import { appHomePath } from '@/lib/route-guards';

// The public site's header parts, which site-layout.tsx puts in the one header every public page shares.

/** The app rail's icon links, here floating over the sky. */
const navLinkClassName =
  'flex size-9 shrink-0 items-center justify-center rounded-lg text-sidebar-foreground hover:bg-interaction-hover focus-visible:outline-2 focus-visible:outline-ring [&_svg]:size-4';

/** Links styled as the sidebar's menu items, which need a SidebarProvider these pages don't have. */
const sidebarItemClassName =
  'flex h-8 items-center gap-2 rounded-[calc(var(--radius-sm)+2px)] p-2 text-xs text-sidebar-foreground ring-custom-focus-ring outline-hidden hover:bg-interaction-hover hover:text-sidebar-accent-foreground focus-visible:ring-2 [&_svg]:size-4 [&_svg]:shrink-0';

/** The header's links: the sidebar item's look, scaled up to suit the page, in medium weight. */
const headerLinkClassName = cn(sidebarItemClassName, 'h-9 px-3 text-sm font-medium');

/**
 * The account menu fades in from just off to the right once it's known what it shows, the same quick ease-out the
 * sign-in screens use.
 */
const menuEntrance: Transition = { duration: 0.5, ease: [0.22, 1, 0.36, 1] };

/**
 * Across the top right: a way to sign in, or for someone signed in, the app rail's pinned links and the account link.
 * Whichever it is fades in once it's known (see useAccountMenu); while a browser that has signed in before waits for
 * its session, the corner stays empty rather than showing a sign-in button that's about to be replaced. If the studio
 * can't be reached, a status saying so fades in there instead, and the rest of the page carries on.
 */
export const AccountMenu: FC = () => {
  const menu = useAccountMenu();
  if (menu.status === 'offline') {
    return (
      <motion.p
        role="status"
        initial={{ opacity: 0, x: 8 }}
        animate={{ opacity: 1, x: 0 }}
        transition={menuEntrance}
        className="flex h-9 items-center gap-2 rounded-full bg-background/60 px-4 text-sm font-medium text-muted-foreground backdrop-blur-md"
      >
        <CloudSlashIcon className="size-4" aria-hidden="true" />
        Studio is currently offline
      </motion.p>
    );
  }
  if (menu.status === 'waiting') return <div aria-hidden="true" className="h-9" />;
  if (menu.status === 'signed-out') {
    return (
      <motion.nav
        aria-label="Account"
        initial={{ opacity: 0, x: 8 }}
        animate={{ opacity: 1, x: 0 }}
        transition={menuEntrance}
        className="flex gap-0.5"
      >
        <Button
          size="lg"
          nativeButton={false}
          render={<NavLink to="/sign-in" />}
          className="h-9 rounded-full px-4 text-sm"
        >
          <SignInIcon aria-hidden="true" />
          Sign in
        </Button>
      </motion.nav>
    );
  }
  return (
    <motion.div
      initial={{ opacity: 0, x: 8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={menuEntrance}
      className="flex items-center gap-2"
    >
      {menu.pins.length > 0 && (
        <div className="hidden items-center gap-2 sm:flex">
          <nav aria-label="Pinned" className="flex gap-0.5">
            {menu.pins.map(pin => (
              <Tooltip key={pin.to}>
                <TooltipTrigger render={<NavLink to={pin.to} className={navLinkClassName} />}>
                  <PinIcon kind={pin.kind} />
                  <span className="sr-only">{pin.label}</span>
                </TooltipTrigger>
                <TooltipContent side="bottom">{pin.label}</TooltipContent>
              </Tooltip>
            ))}
          </nav>
          <Separator
            orientation="vertical"
            className="bg-sidebar-foreground/40 data-vertical:h-5 data-vertical:self-auto"
          />
        </div>
      )}
      <nav aria-label="Studio" className="flex gap-0.5">
        <NavLink to={appHomePath} className={headerLinkClassName}>
          <SquaresFourIcon aria-hidden="true" />
          <span className="max-sm:sr-only">Open studio</span>
        </NavLink>
      </nav>
      <nav aria-label="Account" className="flex gap-0.5">
        <NavLink to="/account" className={headerLinkClassName}>
          <UserCircleGearIcon aria-hidden="true" />
          <span className="max-sm:sr-only">My account</span>
        </NavLink>
      </nav>
    </motion.div>
  );
};

/** The site's sections, folded into a menu on a phone, where they don't fit beside the logo and the account menu. */
const SectionsMenu: FC = () => {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<button type="button" aria-label="Sections" className={cn(headerLinkClassName, 'px-2 md:hidden')} />}
      >
        <ListIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-44">
        <DropdownMenuItem render={<NavLink to="/" />}>About</DropdownMenuItem>
        <DropdownMenuItem render={<a href="#" />}>Case studies</DropdownMenuItem>
        <DropdownMenuItem render={<NavLink to="/docs" />}>Docs</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

/**
 * The logo, home to the about page, and the site's sections beside it; on a phone the sections fold into a menu
 * before the logo. Case studies is a placeholder.
 */
export const SiteNav: FC = () => {
  return (
    <div className="flex items-center gap-2 md:gap-6">
      <SectionsMenu />
      <Link to="/" aria-label="conservation.tv, home">
        <BrandLockup>
          <BrandMark className="h-6" />
          <BrandName className="text-lg" />
        </BrandLockup>
      </Link>
      <nav aria-label="Sections" className="hidden gap-0.5 md:flex">
        <NavLink to="/" className={headerLinkClassName}>
          <span>About</span>
        </NavLink>
        <a href="#" className={headerLinkClassName}>
          <span>Case studies</span>
        </a>
        <NavLink to="/docs" className={headerLinkClassName}>
          <span>Docs</span>
        </NavLink>
      </nav>
    </div>
  );
};
