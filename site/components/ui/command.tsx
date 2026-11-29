/**
 * shadcn/ui Command (base variant): `cmdk` for the list, Base UI for the
 * dialog. Colours are the site's `fd` tokens, so the palette follows the theme.
 */

"use client";

import { SearchIcon } from "@/components/chrome/icons";
import { cn } from "@/lib/cn";
import { Dialog } from "@base-ui/react/dialog";
import { Command as Cmdk } from "cmdk";
import type { ComponentProps, ReactNode } from "react";

/**
 * Command root. Owns the input, the list, and keyboard selection.
 *
 * @param props - `cmdk` root props
 */
export function Command({ className, ...props }: ComponentProps<typeof Cmdk>) {
  return (
    <Cmdk
      data-slot="command"
      className={cn("flex h-full w-full flex-col overflow-hidden bg-fd-background text-fd-foreground", className)}
      {...props}
    />
  );
}

/** Props of {@link CommandDialog}. */
export interface CommandDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Accessible name. Not drawn. */
  readonly title: string;
  /** Accessible description. Not drawn. */
  readonly description: string;
  readonly className?: string;
  readonly children: ReactNode;
}

/**
 * Command inside a modal dialog. Focus moves to the input, Escape closes,
 * and children unmount on close, so the palette starts clean each time.
 *
 * @param props - Dialog state and content
 */
export function CommandDialog({ open, onOpenChange, title, description, className, children }: CommandDialogProps) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[100] bg-black/40 backdrop-blur-[2px] transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Popup
          data-slot="command-dialog"
          className={cn(
            "fixed top-[10vh] left-1/2 z-[101] w-[calc(100vw-1.5rem)] max-w-2xl -translate-x-1/2 overflow-hidden rounded-xl border border-fd-border bg-fd-background shadow-2xl outline-none",
            "transition duration-150 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0",
            className,
          )}
        >
          <Dialog.Title className="sr-only">{title}</Dialog.Title>
          <Dialog.Description className="sr-only">{description}</Dialog.Description>
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * Search field with a leading icon.
 *
 * @param props - `cmdk` input props
 */
export function CommandInput({ className, ...props }: ComponentProps<typeof Cmdk.Input>) {
  return (
    <div data-slot="command-input-wrapper" className="flex items-center gap-2.5 border-b border-fd-border px-4">
      <SearchIcon className="size-4 shrink-0 text-fd-muted-foreground" />
      <Cmdk.Input
        data-slot="command-input"
        className={cn(
          "h-12 w-full bg-transparent text-sm outline-none placeholder:text-fd-muted-foreground disabled:cursor-not-allowed disabled:opacity-50",
          className,
        )}
        {...props}
      />
    </div>
  );
}

/**
 * Scrollable list of groups and items.
 *
 * @param props - `cmdk` list props
 */
export function CommandList({ className, ...props }: ComponentProps<typeof Cmdk.List>) {
  return (
    <Cmdk.List
      data-slot="command-list"
      className={cn("max-h-[min(26rem,60vh)] scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain p-1.5", className)}
      {...props}
    />
  );
}

/**
 * Message for a list with no items.
 *
 * @param props - `cmdk` empty props
 */
export function CommandEmpty({ className, ...props }: ComponentProps<typeof Cmdk.Empty>) {
  return (
    <Cmdk.Empty
      data-slot="command-empty"
      className={cn("py-8 text-center text-sm text-fd-muted-foreground", className)}
      {...props}
    />
  );
}

/**
 * Labelled group of items.
 *
 * @param props - `cmdk` group props
 */
export function CommandGroup({ className, ...props }: ComponentProps<typeof Cmdk.Group>) {
  return (
    <Cmdk.Group
      data-slot="command-group"
      className={cn(
        "overflow-hidden py-1 text-fd-foreground [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1.5 [&_[cmdk-group-heading]]:font-mono [&_[cmdk-group-heading]]:text-[10px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-[0.14em] [&_[cmdk-group-heading]]:text-fd-muted-foreground [&_[cmdk-group-heading]]:uppercase",
        className,
      )}
      {...props}
    />
  );
}

/**
 * Hairline between groups.
 *
 * @param props - `cmdk` separator props
 */
export function CommandSeparator({ className, ...props }: ComponentProps<typeof Cmdk.Separator>) {
  return (
    <Cmdk.Separator
      data-slot="command-separator"
      className={cn("-mx-1.5 my-1 h-px bg-fd-border", className)}
      {...props}
    />
  );
}

/**
 * One selectable row.
 *
 * @param props - `cmdk` item props
 */
export function CommandItem({ className, ...props }: ComponentProps<typeof Cmdk.Item>) {
  return (
    <Cmdk.Item
      data-slot="command-item"
      className={cn(
        "group/item relative flex cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-sm outline-none select-none",
        "data-[selected=true]:bg-fd-foreground/6 data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

/**
 * Key hint at the end of a row.
 *
 * @param props - Span props
 */
export function CommandShortcut({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      data-slot="command-shortcut"
      className={cn("ms-auto font-mono text-[11px] text-fd-muted-foreground", className)}
      {...props}
    />
  );
}
