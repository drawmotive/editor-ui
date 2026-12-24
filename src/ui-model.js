export const CONTEXT_TOOL_IDS = Object.freeze(['strokeFillColor','strokeColor','strokeStyle','cornerRadius','editText',
  'textSizeSmall','textSizeMedium','textSizeLarge','bold','italic','textAlign','lineStartStyle','lineEndStyle',
  'swapLineEndpoints','lineRouting','numbering','group','moreOptions']);
export const CONTEXT_PANEL_IDS = Object.freeze(['strokeFillColor','strokeColor','strokeStyle','textAlign',
  'lineStartStyle','lineEndStyle','lineRouting','numbering','moreOptions']);
/** The canvas selects a bound label together with its owner. Group titles
 * stay editable by name, but appearance commands always target the frame. */
export function selectionSubjects(items) {
  if (items.length !== 2) return items;
  const label = items.find(item => item.kind === 'BoundText');
  const owner = label && items.find(item => item.id === label.bindingItemId);
  return owner ? [owner.kind === 'Group' ? owner : label] : items;
}

/** A native numbering snapshot identifies eligible objects and supplies the current range. */
export function itemNumbering(item) {
  const value = item.resolved?.numbering;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { number, prefix, maximum, drawingEnabled } = value;
  if ((number === null || (Number.isSafeInteger(number) && number > 0)) && typeof prefix === 'string' &&
      Number.isSafeInteger(maximum) && maximum >= 0 && typeof drawingEnabled === 'boolean') return value;
}

/** Use only immutable capability summaries. Mixed selections must support every action. */
export function contextTools(items, options, groupCount = 0) {
  items = selectionSubjects(items);
  if (!options.visible || !items.length || items.some(item => options.objectTypes && !options.objectTypes.includes(item.kind))) return [];
  const all = capability => items.every(item => item.capabilities[capability]);
  const tools = [];
  if (all('text')) {
    tools.push('strokeColor','textSizeSmall','textSizeMedium','textSizeLarge','bold','italic','textAlign');
  } else {
    if (all('line')) tools.push('lineStartStyle','swapLineEndpoints','lineEndStyle','lineRouting');
    if (all('stroke')) tools.push(all('fill') ? 'strokeFillColor' : 'strokeColor');
    if (all('stroke')) tools.push('strokeStyle');
    if (all('cornerRadius')) tools.push('cornerRadius');
  }
  // Text and number editing both need one effective target.
  if (all('editText') && items.length === 1) tools.push('editText');
  if (items.length === 1 && itemNumbering(items[0])) tools.push('numbering');
  if (groupCount > 1) tools.push('group');
  tools.push('moreOptions');
  return tools.filter(id => (!options.tools || options.tools.includes(id)) &&
    (!CONTEXT_PANEL_IDS.includes(id) || !options.panels || options.panels.includes(id)));
}

/** Above the selection when space permits, otherwise below; never outside the host. */
export function placeFloating(anchor, size, viewport) {
  const clamp = (value, limit, extent) => Math.max(4, Math.min(value, limit - extent - 4));
  return {
    left: clamp(anchor.left, viewport.width, size.width),
    top: clamp(anchor.top - size.height - 10 >= 4 ? anchor.top - size.height - 10 : anchor.bottom + 10, viewport.height, size.height),
  };
}

/** Convert canvas CSS pixels through both DOM transforms into overlay CSS pixels. */
export function mapCanvasBounds(bounds, canvas, canvasSize, host, hostSize) {
  const x = value => ((canvas.left - host.left) + value * canvas.width / (canvasSize.width || 1)) * (hostSize.width || 1) / (host.width || 1);
  const y = value => ((canvas.top - host.top) + value * canvas.height / (canvasSize.height || 1)) * (hostSize.height || 1) / (host.height || 1);
  return { left: x(bounds.left), top: y(bounds.top), right: x(bounds.right), bottom: y(bounds.bottom) };
}
