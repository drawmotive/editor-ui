import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Button, Checkbox, FocusTrap } from '@mantine/core';
import type { EditorInstance, EditorScreenBounds, EditorSelectionSnapshot } from '@drawmotive/editor';
import { ToolButton } from './controls.js';
import { mapCanvasBounds } from './ui-model.js';

type GroupGuard = Pick<EditorSelectionSnapshot, 'token' | 'revision'>;
type Point = { x: number; y: number };
type ObjectRow = { id: string; label: string; kind: string; parentId: string | null; bounds: EditorScreenBounds };
interface GroupContext {
  guard: GroupGuard;
  eligibleCount: number;
  createError: string | null;
  groupId: string | null;
  parentId: string | null;
  canMoveOut: boolean;
  moveOutDestinationId: string | null;
  connectorCount: number;
  objects: readonly ObjectRow[];
  destinationIds: readonly (string | null)[];
  placementBounds: EditorScreenBounds | null;
}
interface PlacementRequest { guard: GroupGuard; destinationId: string | null; offset: Point; }
interface PlacementPreview {
  valid: boolean;
  reason: string | null;
  targetBounds: EditorScreenBounds | null;
  bounds: readonly EditorScreenBounds[];
}
// Older public SDKs can still mount this UI. The interface stays internal until both packages ship together.
interface GroupEditor {
  getGroupContext(options?: { includeObjects?: boolean }): Promise<GroupContext>;
  selectObjects(ids: readonly string[], guard: GroupGuard): Promise<unknown>;
  createGroup(guard: GroupGuard): Promise<string>;
  ungroup(guard: GroupGuard, detach?: boolean): Promise<unknown>;
  previewGroupPlacement(request: PlacementRequest): Promise<PlacementPreview>;
  commitGroupPlacement(request: PlacementRequest): Promise<unknown>;
}
function grouping(editor: EditorInstance): GroupEditor | null {
  const candidate = editor as EditorInstance & Partial<GroupEditor>;
  return typeof candidate.getGroupContext === 'function' && typeof candidate.selectObjects === 'function' &&
    typeof candidate.createGroup === 'function' && typeof candidate.ungroup === 'function' &&
    typeof candidate.previewGroupPlacement === 'function' && typeof candidate.commitGroupPlacement === 'function'
    ? candidate as GroupEditor : null;
}

const origin = { x: 0, y: 0 };
const moves: Readonly<Record<string, Point>> = {
  ArrowUp: { x: 0, y: -8 }, ArrowDown: { x: 0, y: 8 }, ArrowLeft: { x: -8, y: 0 }, ArrowRight: { x: 8, y: 0 },
};
const nativeCanvas = (container: HTMLElement) => container.querySelector<HTMLCanvasElement>('.drawmotive-canvas-host canvas');
const errorCode = (reason: unknown) => (reason as { code?: string })?.code;
const errorMessage = (reason: unknown) => (reason as { message?: string })?.message ?? String(reason);
const isStale = (reason: unknown) => ['StaleSelection', 'StaleRevision', 'StaleGroupDestination'].includes(errorCode(reason) ?? '');
function sameGuard(first: GroupGuard, second: GroupGuard | null) {
  return first.revision === second?.revision && first.token.session === second.token.session && first.token.version === second.token.version;
}

function objectPath(rows: readonly ObjectRow[], id: string | null): string {
  const parts: string[] = [];
  for (let row = rows.find(row => row.id === id); row; row = rows.find(parent => parent.id === row?.parentId)) {
    const matching = rows.filter(other => other.parentId === row?.parentId && other.label === row.label);
    // Same-name siblings share a path. Distinguish their rows by stable identity order.
    const index = matching.map(other => other.id).sort().indexOf(row.id);
    parts.unshift(matching.length > 1 ? row.label + ' (' + (index + 1) + ')' : row.label);
  }
  return ['Drawing', ...parts].join(' / ');
}

function GroupDialog({ title, children, onClose, busy }: {
  title: string; children: ReactNode; onClose(): void; busy: boolean;
}) {
  return <div className="dm-group-backdrop">
    <FocusTrap active>
      <section className="dm-group-dialog" role="dialog" aria-modal="true" aria-label={title} aria-busy={busy}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault(); event.stopPropagation();
          if (!busy) onClose();
        }}>
        <h2>{title}</h2>
        {children}
      </section>
    </FocusTrap>
  </div>;
}

function ObjectSelectionDialog({ context, contents, initialIds, busy, onClose, onApply }: {
  context: GroupContext; contents: boolean; initialIds: readonly string[]; busy: boolean;
  onClose(): void; onApply(ids: readonly string[]): void;
}) {
  const rows = contents ? context.objects.filter(row => row.parentId === context.groupId) : context.objects;
  const [selected, setSelected] = useState(() => new Set(initialIds.filter(id => rows.some(row => row.id === id))));
  return <GroupDialog title={contents ? 'Group contents' : 'Select objects'} busy={busy} onClose={onClose}>
    {contents && <p aria-label="Group path">{objectPath(context.objects, context.groupId)}</p>}
    <div className="dm-group-rows">
      {rows.map((row, index) => <Checkbox key={row.id} label={<>
        <span>{row.label}</span>
        {!contents && row.parentId !== null && <small>{objectPath(context.objects, row.parentId)}</small>}
        {rows.some(other => other.id !== row.id && other.parentId === row.parentId && other.label === row.label) &&
          <small>{objectPath(context.objects, row.id)}</small>}
      </>} disabled={busy} checked={selected.has(row.id)} data-autofocus={index === 0 || undefined}
      onChange={event => {
        const checked = event.currentTarget.checked;
        setSelected(previous => {
          const next = new Set(previous);
          if (checked) next.add(row.id); else next.delete(row.id);
          return next;
        });
      }}/>) }
      {!rows.length && <p>{contents ? 'This group is empty.' : 'This drawing is empty.'}</p>}
    </div>
    <div className="dm-group-actions">
      <span aria-live="polite">{selected.size} selected</span>
      <Button variant="default" onClick={onClose} disabled={busy} data-autofocus={!rows.length || undefined}>Cancel</Button>
      <Button onClick={() => onApply([...selected])} disabled={busy || selected.size === 0}>Apply</Button>
    </div>
  </GroupDialog>;
}

function PreviewInk({ preview, container, overlay, ghosts }: {
  preview: PlacementPreview; container: HTMLElement; overlay: HTMLElement | null; ghosts: boolean;
}) {
  const canvas = nativeCanvas(container);
  if (!canvas || !overlay) return null;
  const map = (bounds: EditorScreenBounds) => {
    const rect = mapCanvasBounds(bounds, canvas.getBoundingClientRect(), { width: canvas.clientWidth, height: canvas.clientHeight },
      overlay.getBoundingClientRect(), { width: overlay.clientWidth, height: overlay.clientHeight });
    return { top: rect.top, left: rect.left, width: rect.right - rect.left, height: rect.bottom - rect.top };
  };
  return <div className="dm-group-preview" data-valid={preview.valid} aria-hidden="true">
    {preview.targetBounds && <span className="dm-group-preview-target" style={map(preview.targetBounds)}/>}
    {ghosts && preview.bounds.map((bounds, index) => <span key={index} className="dm-group-preview-ghost" style={map(bounds)}/>)}
  </div>;
}

function GroupMove({ api, context, container, overlay, initialDestination, prepareDestination, onDestination, onClose, onFailure, onCommit, busy }: {
  api: GroupEditor; context: GroupContext; container: HTMLElement; overlay: HTMLElement | null;
  initialDestination: string | null; prepareDestination(id: string | null): Promise<GroupContext>; onDestination(id: string | null): void; onClose(): void;
  onFailure(reason: unknown): void; onCommit(request: PlacementRequest, name: string): void; busy: boolean;
}) {
  const [destination, setDestination] = useState(initialDestination);
  const [placing, setPlacing] = useState(false);
  const [preview, setPreview] = useState<PlacementPreview | null>(null);
  const [placementBounds, setPlacementBounds] = useState(context.placementBounds);
  const destinationChoice = useRef(0);
  const surface = useRef<HTMLDivElement>(null), offset = useRef(origin);
  const previewRequest = useRef<PlacementRequest | null>(null), previewInFlight = useRef(false), alive = useRef(false);
  const targetName = objectPath(context.objects, destination);
  function request(next: Point) { return { guard: context.guard, destinationId: destination, offset: next }; }
  function update(next: PlacementRequest) {
    previewRequest.current = next;
    if (previewInFlight.current) return;
    previewInFlight.current = true;
    // Pointer movement replaces the queued sample while the native bridge is busy.
    void (async () => {
      try {
        while (alive.current && previewRequest.current) {
          const pending = previewRequest.current;
          const result = await api.previewGroupPlacement(pending);
          if (!alive.current || pending !== previewRequest.current) continue;
          previewRequest.current = null;
          setPreview(result);
        }
      } catch (reason) {
        previewRequest.current = null;
        if (alive.current) onFailure(reason);
      } finally { previewInFlight.current = false; }
    })();
  }
  useEffect(() => {
    alive.current = true;
    select(initialDestination);
    return () => { alive.current = false; previewRequest.current = null; };
  }, []);
  function select(id: string | null) {
    setDestination(id);
    onDestination(id);
    setPreview(null);
    const choice = ++destinationChoice.current;
    previewRequest.current = null;
    void prepareDestination(id).then(next => {
      if (!alive.current || choice !== destinationChoice.current) return;
      setPlacementBounds(next.placementBounds);
      update({ guard: next.guard, destinationId: id, offset: origin });
    }, reason => {
      if (alive.current && choice === destinationChoice.current) onFailure(reason);
    });
  }
  function pointer(x: number, y: number) {
    const canvas = nativeCanvas(container), bounds = placementBounds;
    if (!canvas || !bounds) return offset.current;
    const rect = canvas.getBoundingClientRect();
    return { x: (x - rect.left) * canvas.clientWidth / rect.width - (bounds.left + bounds.right) / 2,
      y: (y - rect.top) * canvas.clientHeight / rect.height - (bounds.top + bounds.bottom) / 2 };
  }
  function move(next: Point) {
    offset.current = next;
    update(request(next));
  }
  const ink = preview && <PreviewInk preview={preview} container={container} overlay={overlay} ghosts={placing}/>;
  if (!placing) return <>
    {ink}
    <GroupDialog title="Move to group" onClose={onClose} busy={busy}>
      <div className="dm-group-destinations" role="group" aria-label="Destination">
        {context.destinationIds.map(id => <Button key={id ?? ''} variant={id === destination ? 'light' : 'subtle'}
          aria-pressed={id === destination} disabled={busy} data-autofocus={id === initialDestination || undefined}
          onClick={() => select(id)}>{objectPath(context.objects, id)}</Button>)}
      </div>
      <p aria-live="polite">{preview?.reason ?? (!preview ? 'Checking destination…' : '')}</p>
      <div className="dm-group-actions">
        <Button variant="default" disabled={busy} onClick={onClose}>Cancel</Button>
        {preview?.valid
          ? <Button disabled={busy} onClick={() => onCommit(request(origin), targetName)}>Move here</Button>
          : <Button disabled={!preview || busy} onClick={() => setPlacing(true)}>Choose location</Button>}
      </div>
    </GroupDialog>
  </>;
  return <FocusTrap active><div><div ref={surface} data-autofocus className="dm-group-placement" role="region" aria-label="Place selection" tabIndex={0} aria-busy={busy}
    onPointerMove={event => { if (!busy && event.pointerType !== 'touch') move(pointer(event.clientX, event.clientY)); }}
    onPointerCancel={() => { if (!busy) onClose(); }}
    onClick={event => {
      if (busy || (event.target as HTMLElement).closest('.dm-group-placement-info')) return;
      const next = pointer(event.clientX, event.clientY);
      move(next);
      onCommit(request(next), targetName);
    }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (!busy) onClose();
      } else if (!event.altKey && !event.ctrlKey && !event.metaKey && event.target === surface.current &&
          (event.key === 'Enter' || Object.hasOwn(moves, event.key))) {
        event.preventDefault(); event.stopPropagation();
        if (busy) return;
        if (event.key === 'Enter') { if (!event.repeat) onCommit(request(offset.current), targetName); }
        else move({ x: offset.current.x + moves[event.key].x, y: offset.current.y + moves[event.key].y });
      }
    }}>
    {ink}
    <div className="dm-group-placement-info">
      <strong>{'Move to ' + targetName}</strong>
      <span aria-live="polite">{preview?.valid ? 'Click, tap, or press Enter to place.' : preview?.reason ?? 'Checking placement…'}<br/>Arrow keys move the selection.</span>
      <Button variant="default" disabled={busy} onClick={onClose}>Cancel</Button>
    </div>
  </div></div></FocusTrap>;
}

type Draft = { kind: 'objects' | 'contents' | 'ungroup' | 'move'; context: GroupContext; selected: readonly string[]; };
interface GroupControlOptions {
  editor: EditorInstance;
  container: HTMLElement;
  overlay: RefObject<HTMLDivElement | null>;
  selection: EditorSelectionSnapshot | null;
  revision: string | null;
  enabled: boolean;
  busy: boolean;
  setPanel(value: string | null): void;
  run(action: () => Promise<unknown>, key?: string): Promise<boolean>;
}

/** Group workflow state belongs to this editor session and retires before another session can acquire the canvas. */
export function useGroupControls({ editor, container, overlay, selection, revision, enabled, busy, setPanel, run }: GroupControlOptions) {
  const api = grouping(editor);
  const [facts, setFacts] = useState<GroupContext | null>(null), [unsupported, setUnsupported] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null), [status, setStatus] = useState('');
  const focus = useRef<HTMLElement | 'more' | null>(null), destination = useRef<string | null>(null);
  const running = useRef(false), active = useRef(false), reference = useRef(selection);
  reference.current = selection;
  const supported = !!api && !unsupported;
  const available = enabled && supported;
  const current = facts && sameGuard(facts.guard, selection) ? facts : null;

  function rememberFocus() {
    const element = container.ownerDocument.activeElement;
    const win = container.ownerDocument.defaultView!;
    focus.current = element instanceof win.HTMLElement ? element.closest('.dm-panel') ? 'more' : element : null;
  }
  function restoreFocus() {
    const previous = focus.current;
    focus.current = null;
    container.ownerDocument.defaultView!.requestAnimationFrame(() => {
      if (!active.current) return;
      const target = previous === 'more' ? overlay.current?.querySelector<HTMLElement>('[data-testid="context-toolbar-more-options"]') : previous;
      (target?.isConnected && !target.matches(':disabled') && target !== container.ownerDocument.body ? target : nativeCanvas(container))?.focus({ preventScroll: true });
    });
  }
  function close(message = '') {
    setDraft(null);
    if (message) setStatus(message);
    restoreFocus();
  }
  function fail(reason: unknown) {
    if (isStale(reason)) close(errorMessage(reason));
    else setStatus(errorMessage(reason));
  }
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    if (!api || !available || !selection || busy) return;
    let live = true;
    void api.getGroupContext().then(value => { if (live) setFacts(value); }, reason => {
      if (live && errorCode(reason) === 'UnsupportedOperation') setUnsupported(true);
    });
    return () => { live = false; };
  }, [api, available, busy, selection?.revision, selection?.token.session, selection?.token.version]);
  useEffect(() => {
    if (!draft || running.current) return;
    if (!available) { close(); return; }
    if (sameGuard(draft.context.guard, selection) && draft.context.guard.revision === revision) return;
    const target = draft.kind === 'move' ? destination.current : null;
    if (target && api && revision !== draft.context.guard.revision) {
      close('The drawing changed. Choose the destination again.');
      void api.getGroupContext({ includeObjects: true }).then(value => {
        if (active.current && !value.objects.some(row => row.id === target)) setStatus('The destination group was removed.');
      }, () => {});
    } else close('The drawing or selection changed. Open the group action again.');
  }, [draft, available, selection?.revision, selection?.token.session, selection?.token.version, revision]);
  useEffect(() => {
    if (!status || draft) return;
    const timer = container.ownerDocument.defaultView!.setTimeout(() => setStatus(''), 6500);
    return () => container.ownerDocument.defaultView!.clearTimeout(timer);
  }, [container, status, draft]);

  async function perform(action: () => Promise<void>, opening = false) {
    if (!available || busy || running.current) return;
    if (opening) { rememberFocus(); setPanel(null); }
    setStatus('');
    await run(async () => {
      running.current = true;
      try { await action(); }
      catch (reason) {
        if (!active.current) return;
        fail(reason);
        if (opening && !isStale(reason)) restoreFocus();
      } finally { running.current = false; }
    });
  }
  async function capture(includeObjects = false) {
    const observed = reference.current;
    const result = await api!.getGroupContext({ includeObjects });
    if (!sameGuard(result.guard, observed) || !sameGuard(result.guard, reference.current)) throw Object.assign(new Error('The selection changed. Open the group action again.'), { code: 'StaleSelection' });
    return result;
  }
  async function prepareDestination(id: string | null, context: GroupContext) {
    const canvas = nativeCanvas(container), bounds = context.objects.find(row => row.id === id)?.bounds;
    if (!canvas || !bounds || (bounds.left >= 0 && bounds.top >= 0 &&
      bounds.right <= canvas.clientWidth && bounds.bottom <= canvas.clientHeight)) return context;
    await editor.fitViewport();
    return capture(true);
  }
  function open(kind: Draft['kind'], moveOut = false) {
    return perform(async () => {
      const context = await capture(true);
      if (!active.current) return;
      destination.current = moveOut ? context.moveOutDestinationId : context.destinationIds[0] ?? null;
      setDraft({ kind, context, selected: reference.current?.items.map(item => item.id) ?? [] });
    }, true);
  }
  function create() {
    return perform(async () => {
      const { guard, createError, eligibleCount } = await capture();
      if (createError) { close(createError); return; }
      await api!.createGroup(guard);
      if (active.current) close('Group created with ' + eligibleCount + (eligibleCount === 1 ? ' object' : ' objects'));
    }, true);
  }
  function rename(id: string) {
    return perform(async () => {
      await capture();
      await editor.beginTextEditing(id);
      if (editor.textEditing !== 'inline') return;
      const document = container.ownerDocument;
      const titleEditor = container.querySelector('[data-testid="d-canvas-content-editable"]');
      titleEditor?.addEventListener('blur', () => {
        document.defaultView!.requestAnimationFrame(() => {
          if (active.current && document.activeElement === document.body) restoreFocus();
        });
      }, { once: true });
    }, true);
  }
  function parent() {
    return perform(async () => {
      const { parentId, guard } = await capture();
      if (parentId === null) return;
      await api!.selectObjects([parentId], guard);
      if (active.current) close('Parent group selected');
    }, true);
  }
  function ungroup() {
    return perform(async () => {
      const context = await capture();
      if (!active.current || !context.groupId) return;
      if (context.connectorCount) setDraft({ kind: 'ungroup', context, selected: [] });
      else {
        await api!.ungroup(context.guard, false);
        if (active.current) close('Group removed');
      }
    }, true);
  }
  function menuButton(label: string, action: () => Promise<unknown>, detail?: string) {
    return <ToolButton aria-label={label} aria-description={detail} className="dm-menu-item" onClick={() => void action()}>
      <span>{label}{detail && ' (' + detail + ')'}</span>
    </ToolButton>;
  }
  const primary = available && current && !current.createError && current.eligibleCount > 1 ? current.eligibleCount : 0;
  const menu = available && current && selection?.items.length ? <>
    {!primary && menuButton('Group', create, current.eligibleCount + ' eligible')}
    {current.groupId && menuButton('Group contents', () => open('contents'))}
    {current.groupId && editor.textEditing !== 'disabled' && menuButton('Rename group', () => rename(current.groupId!))}
    {current.parentId && menuButton('Select parent group', parent)}
    {current.destinationIds.length > 0 && current.placementBounds && menuButton('Move to group…', () => open('move'))}
    {current.canMoveOut && menuButton('Move out of group', () => open('move', true))}
    {current.groupId && menuButton('Ungroup', ungroup)}
  </> : null;
  const chrome = <>
    <div className="dm-object-drop-layout dm-group-status" role="status" aria-label="Group status">{status}</div>
    {draft && (draft.kind === 'move' ? <GroupMove api={api!} context={draft.context} container={container} overlay={overlay.current}
      initialDestination={destination.current} prepareDestination={id => prepareDestination(id, draft.context)} onDestination={value => { destination.current = value; }} onClose={() => close()} busy={busy}
      onFailure={fail} onCommit={(request, targetName) => void perform(async () => {
        const preview = await api!.previewGroupPlacement(request);
        if (!preview.valid) { setStatus(preview.reason ?? 'The selection cannot be placed here.'); return; }
        await api!.commitGroupPlacement(request);
        if (active.current) close('Moved selection to ' + targetName);
      })}/> : draft.kind === 'ungroup' ? <GroupDialog title="Ungroup" busy={busy} onClose={() => close()}>
        <p>{draft.context.connectorCount} {draft.context.connectorCount === 1 ? 'connector attaches' : 'connectors attach'} directly to this group.</p>
        <p>Detaching switches the affected connectors to straight routing and clears their waypoints.</p>
        <div className="dm-group-actions">
          <Button variant="default" data-autofocus disabled={busy} onClick={() => close()}>Cancel</Button>
          <Button color="red" disabled={busy} onClick={() => void perform(async () => {
            await api!.ungroup(draft.context.guard, true);
            if (active.current) close('Group removed and connectors detached');
          })}>Ungroup and detach</Button>
        </div>
      </GroupDialog> : <ObjectSelectionDialog context={draft.context} contents={draft.kind === 'contents'} initialIds={draft.selected}
        busy={busy} onClose={() => close()} onApply={ids => void perform(async () => {
          await api!.selectObjects(ids, draft.context.guard);
          if (active.current) close(ids.length + (ids.length === 1 ? ' object selected' : ' objects selected'));
        })}/>)}
  </>;
  return { supported, available:available&&selection!==null, primary, menu, chrome, create, ungroup, rename, selectObjects: () => open('objects') };
}
