// Capture margins are measured outside the selected DOM bounds, in CSS pixels.
function expandCaptureBox(box, margin = 3) {
  const amount = edge => Math.max(0, Math.min(256, Number(typeof margin === 'object' && margin !== null ? margin[edge] : margin) || 0));
  const left = Math.min(amount('left'), Math.max(0, Number(box.docLeft) || 0));
  const top = Math.min(amount('top'), Math.max(0, Number(box.docTop) || 0));
  const maxWidth = Math.max(1, Number(box.viewportWidth) || 1);
  const right = Math.min(amount('right'), Math.max(0, maxWidth - (Number(box.docLeft) || 0) - box.width));
  const documentHeight = Number(box.documentHeight);
  const bottom = Number.isFinite(documentHeight) && documentHeight > 0
    ? Math.min(amount('bottom'), Math.max(0, documentHeight - box.docTop - box.height)) : 0;
  const shiftBounds = bounds => bounds ? {
    ...bounds,
    ...(Number.isFinite(bounds.minLeft) ? { minLeft: bounds.minLeft + left, maxRight: bounds.maxRight + left } : {}),
    ...(Number.isFinite(bounds.minTop) ? { minTop: bounds.minTop + top, maxBottom: bounds.maxBottom + top } : {}),
    ...(Number.isFinite(bounds.left) ? { left: bounds.left + left, right: bounds.right + left } : {}),
    ...(Number.isFinite(bounds.top) ? { top: bounds.top + top, bottom: bounds.bottom + top } : {})
  } : bounds;
  return {
    ...box, docLeft: box.docLeft - left, docTop: box.docTop - top,
    width: box.width + left + right, height: box.height + top + bottom,
    marginLeft: left, marginTop: top, marginRight: right, marginBottom: bottom,
    mediaBounds: shiftBounds(box.mediaBounds), avatarBounds: shiftBounds(box.avatarBounds)
  };
}

// Signed offsets adjust each edge of the already expanded box, in CSS pixels.
function adjustCaptureBox(box, edges = {}) {
  const number = value => Number.isFinite(Number(value)) ? Math.max(-10000, Math.min(10000, Number(value))) : 0;
  const oldLeft = box.docLeft, oldTop = box.docTop;
  const maxX = Math.max(1, Number(box.viewportWidth) || 1);
  const maxY = Number(box.documentHeight) > 0 ? Number(box.documentHeight) : box.docTop + box.height;
  const left = Math.min(maxX - 1, Math.max(0, oldLeft + number(edges.left)));
  const top = Math.min(maxY - 1, Math.max(0, oldTop + number(edges.top)));
  const right = Math.min(maxX, Math.max(left + 1, oldLeft + box.width + number(edges.right)));
  const bottom = Math.min(maxY, Math.max(top + 1, oldTop + box.height + number(edges.bottom)));
  const dx = oldLeft - left, dy = oldTop - top;
  const shift = bounds => bounds ? {
    ...bounds,
    ...(Number.isFinite(bounds.minLeft) ? { minLeft: bounds.minLeft + dx, maxRight: bounds.maxRight + dx } : {}),
    ...(Number.isFinite(bounds.minTop) ? { minTop: bounds.minTop + dy, maxBottom: bounds.maxBottom + dy } : {}),
    ...(Number.isFinite(bounds.left) ? { left: bounds.left + dx, right: bounds.right + dx } : {}),
    ...(Number.isFinite(bounds.top) ? { top: bounds.top + dy, bottom: bounds.bottom + dy } : {})
  } : bounds;
  return { ...box, docLeft: left, docTop: top, width: right - left, height: bottom - top,
    marginLeft: (box.marginLeft || 0) + dx, marginTop: (box.marginTop || 0) + dy,
    mediaBounds: shift(box.mediaBounds), avatarBounds: shift(box.avatarBounds) };
}
