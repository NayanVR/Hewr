import type { Chat } from "@hewr/contracts";
import { cn } from "cn";
import { Archive, ArchiveRestore, Ellipsis, Pencil, Pin, PinOff, Plus } from "lucide-react";
import { useRef, useState } from "react";
import { IconButton } from "@/components/icon-button.tsx";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { api, attempt } from "./api.ts";
import { row } from "./Sidebar.tsx";
import { newChat, openChat, useApp } from "./store.ts";

/** The chats of one app. Each does its own work, at the same time as the others. */
export function Chats({ chats }: { chats: readonly Chat[] }) {
  const away = chats.filter((chat) => chat.archived);
  const item = (chat: Chat) => <Row key={chat.id} chat={chat} />;
  return (
    <section className="mt-5">
      <div className="mb-1 flex items-center justify-between pl-2">
        <h3 className="text-xs font-medium text-sidebar-muted">Chats</h3>
        <IconButton label="New chat" size="icon-sm" className="hover:bg-sidebar-hover" data-go onClick={() => void newChat()}>
          <Plus />
        </IconButton>
      </div>
      <ul className="space-y-0.5">{chats.filter((chat) => !chat.archived).map(item)}</ul>
      {away.length > 0 && (
        <details className="mt-3">
          <summary className="ml-2 text-xs text-sidebar-muted">Put away ({away.length})</summary>
          <ul className="mt-1 space-y-0.5">{away.map(item)}</ul>
        </details>
      )}
    </section>
  );
}

function Row({ chat }: { chat: Chat }) {
  const current = useApp((s) => s.page === "build" && s.open?.chat === chat.id);
  const [renaming, setRenaming] = useState(false);
  /** A menu gives the focus back when it closes, except when what was chosen takes it. */
  const toRename = useRef(false);
  const update = (patch: Partial<Pick<Chat, "title" | "pinned" | "archived">>) => void attempt(api("chat.update", { chat: chat.id, ...patch }));

  if (renaming) {
    return (
      <li>
        <Input
          aria-label="Chat name"
          defaultValue={chat.title}
          maxLength={60}
          autoFocus
          onFocus={(e) => e.target.select()}
          className="selectable bg-background"
          onBlur={(e) => {
            const title = e.target.value.trim();
            if (title && title !== chat.title) update({ title });
            toRename.current = false;
            setRenaming(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") e.currentTarget.value = chat.title;
            if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur();
          }}
        />
      </li>
    );
  }

  const title = chat.title || "New chat";
  const fresh = chat.unread && !current;
  return (
    <li className={cn("group flex items-center", row(current))}>
      <button type="button" aria-current={current || undefined} className="min-w-0 flex-1 rounded-lg px-2 py-1.5 text-left" data-go onClick={() => openChat(chat.id)}>
        <span className="flex items-center gap-1.5">
          {fresh && (
            <span className="size-2 shrink-0 rounded-full bg-app">
              <span className="sr-only">Finished: </span>
            </span>
          )}
          <span className={cn("truncate", fresh && "font-semibold")}>{title}</span>
          {chat.pinned && <Pin size={12} aria-label="Pinned" className="shrink-0 text-sidebar-muted" />}
        </span>
        {chat.running ? (
          <span className="working block text-xs font-medium text-app">Working…</span>
        ) : (
          chat.unjoined && <span className="block text-xs text-sidebar-muted">Not finished</span>
        )}
      </button>
      {chat.title && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`More for ${title}`}
                className="mr-0.5 text-sidebar-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100 aria-expanded:opacity-100 pointer-coarse:opacity-100 hover:bg-sidebar-hover"
              />
            }
          >
            <Ellipsis />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-44" finalFocus={() => !toRename.current}>
            <DropdownMenuItem
              onClick={() => {
                toRename.current = true;
                setRenaming(true);
              }}
            >
              <Pencil /> Rename
            </DropdownMenuItem>
            {!chat.archived && (
              <DropdownMenuItem onClick={() => update({ pinned: !chat.pinned })}>
                {chat.pinned ? <PinOff /> : <Pin />} {chat.pinned ? "Unpin" : "Pin to the top"}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem disabled={chat.running} onClick={() => update({ archived: !chat.archived })}>
              {chat.archived ? <ArchiveRestore /> : <Archive />} {chat.archived ? "Bring back" : "Put away"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}
