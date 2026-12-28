'use client';

/**
 * ComposerAttachMenu — the ONE attach control in every composer toolbar.
 *
 * Owner report (2026-12-25): an earlier pass added a standalone folder-upload icon
 * beside the attach button and the composer bar felt congested ("we didn't want
 * a new folder icon just the ability to upload folders"). Folder upload now
 * lives INSIDE the existing attach control as a small accessible menu
 * ("Upload files" · "Upload folder"); drag-and-drop folder/ZIP uploads are
 * unchanged. One top-level button per toolbar.
 *
 * A11y (menu-button pattern): aria-haspopup / aria-expanded / aria-controls on
 * the trigger, role="menu" + role="menuitem" rows (44px targets), ArrowUp /
 * ArrowDown / Home / End move focus, Escape closes and returns focus to the
 * trigger, outside pointerdown and Tab close the menu. The trigger inherits
 * COMPOSER_TOOL_BTN's 44px hit-area pseudo-element.
 */

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { FileUp, FolderUp, Loader2, Paperclip, Plus } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import { COMPOSER_ATTACH_BTN } from './ChatComposer';

export interface ComposerAttachMenuProps {
  /** Open the hidden `<input type="file" multiple>` picker. */
  onPickFiles: () => void;
  /** Open the hidden `<input type="file" webkitdirectory>` folder picker. */
  onPickFolder: () => void;
  /** Trigger glyph: '+' for the plain/coding composers, 'paperclip' for the supervisor chat. */
  icon?: 'plus' | 'paperclip';
  /** Trigger tooltip override (the coding composer names the kinds it accepts). */
  filesTitle?: string;
  /** Attachment work in flight — the trigger shows a spinner. */
  busy?: boolean;
  /** Staged attachments exist — accent the default trigger. */
  active?: boolean;
  /** Disable the trigger (the plain chat did this while `uploading`). */
  disabled?: boolean;
  /** Full trigger class override (supervisor chat's own 44px coarse-pointer circle). */
  triggerClassName?: string;
}

const MENU_ITEM_CLASS =
  'flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-sm text-ink ' +
  'transition-colors hover:bg-hover focus:bg-hover focus:outline-none';

export default function ComposerAttachMenu({
  onPickFiles,
  onPickFolder,
  icon = 'plus',
  filesTitle,
  busy = false,
  active = false,
  disabled = false,
  triggerClassName,
}: ComposerAttachMenuProps) {
  const t = useT('composer');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const focusIndexRef = useRef(0);
  const menuId = useId();

  // Opening moves focus into the menu (first item, or last on ArrowUp).
  useEffect(() => {
    if (!open) return;
    const target = itemRefs.current[focusIndexRef.current] ?? itemRefs.current[0];
    target?.focus();
  }, [open]);

  // Outside click / pointer closes the menu.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const closeToTrigger = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  const choose = useCallback((which: 'files' | 'folder') => {
    setOpen(false);
    // Synchronous inside the click gesture so the hidden input's .click() opens.
    if (which === 'files') onPickFiles();
    else onPickFolder();
  }, [onPickFiles, onPickFolder]);

  // Click-to-toggle: closing from the trigger returns focus to it, opening always
  // starts on the first item (never a stale ArrowUp position from a past open).
  const onTriggerClick = () => {
    if (open) {
      setOpen(false);
      triggerRef.current?.focus();
    } else {
      focusIndexRef.current = 0;
      setOpen(true);
    }
  };

  const onTriggerKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      focusIndexRef.current = e.key === 'ArrowUp' ? 1 : 0;
      if (open) itemRefs.current[focusIndexRef.current]?.focus();
      else setOpen(true);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      closeToTrigger();
    }
  };

  const onMenuKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = itemRefs.current.filter((el): el is HTMLButtonElement => !!el);
    if (!items.length) return;
    const current =
      document.activeElement instanceof HTMLButtonElement ? items.indexOf(document.activeElement) : -1;
    switch (e.key) {
      case 'Escape':
        e.preventDefault();
        closeToTrigger();
        break;
      case 'ArrowDown':
        e.preventDefault();
        items[(current + 1 + items.length) % items.length]?.focus();
        break;
      case 'ArrowUp':
        e.preventDefault();
        items[(current - 1 + items.length) % items.length]?.focus();
        break;
      case 'Home':
        e.preventDefault();
        items[0]?.focus();
        break;
      case 'End':
        e.preventDefault();
        items[items.length - 1]?.focus();
        break;
      case 'Tab':
        // Let focus leave the menu; close so no orphan popover remains.
        setOpen(false);
        break;
      default:
        break;
    }
  };

  const triggerClasses =
    triggerClassName ?? cn(COMPOSER_ATTACH_BTN, active && 'text-ink border-line-2');

  const glyph = busy
    ? <Loader2 className="size-4 animate-spin" />
    : icon === 'paperclip'
      ? <Paperclip className="size-4" />
      : <Plus className="size-[17px]" strokeWidth={1.75} />;

  return (
    <span ref={wrapRef} className="relative inline-flex" data-composer-attach-menu>
      <button
        ref={triggerRef}
        type="button"
        className={triggerClasses}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
        disabled={disabled}
        title={filesTitle ?? t('attachMenu')}
        aria-label={t('attachMenu')}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
      >
        {glyph}
      </button>
      <div
        id={menuId}
        role="menu"
        aria-label={t('attachMenu')}
        hidden={!open}
        onKeyDown={onMenuKeyDown}
        className="absolute bottom-full left-0 z-50 mb-2 min-w-[11.5rem] rounded-xl border border-line bg-raised p-1 shadow-(--shadow)"
      >
        <button
          ref={(el) => { itemRefs.current[0] = el; }}
          type="button"
          role="menuitem"
          tabIndex={-1}
          data-attach-option="files"
          className={MENU_ITEM_CLASS}
          onClick={() => choose('files')}
        >
          <FileUp className="size-4 flex-shrink-0 text-ink-2" strokeWidth={1.75} />
          <span>{t('attachMenuFiles')}</span>
        </button>
        <button
          ref={(el) => { itemRefs.current[1] = el; }}
          type="button"
          role="menuitem"
          tabIndex={-1}
          data-attach-option="folder"
          className={MENU_ITEM_CLASS}
          onClick={() => choose('folder')}
        >
          <FolderUp className="size-4 flex-shrink-0 text-ink-2" strokeWidth={1.75} />
          <span>{t('attachMenuFolder')}</span>
        </button>
      </div>
    </span>
  );
}
