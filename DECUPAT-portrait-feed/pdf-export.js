// Self-contained image-to-PDF exporter. Every screenshot slice becomes one A4 page.
async function decupatImagePdf(image) {
  const pageW = 595.28;
  const pageH = 841.89;
  const sourceW = image.naturalWidth || image.width;
  const sourceH = image.naturalHeight || image.height;
  if (!sourceW || !sourceH) throw Error('The article screenshot is empty.');
  const sliceH = Math.max(1, Math.floor(sourceW * pageH / pageW));
  const pageData = [];
  for (let y = 0; y < sourceH; y += sliceH) {
    const height = Math.min(sliceH, sourceH - y);
    const canvas = document.createElement('canvas');
    canvas.width = sourceW;
    canvas.height = height;
    canvas.getContext('2d', { alpha: false }).drawImage(image, 0, y, sourceW, height, 0, 0, sourceW, height);
    const blob = await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(Error('PDF page could not be encoded.')), 'image/jpeg', .92));
    pageData.push({ bytes: new Uint8Array(await blob.arrayBuffer()), width: sourceW, height });
    canvas.width = canvas.height = 0;
  }
  const encoder = new TextEncoder();
  const parts = [];
  const offsets = [0];
  let position = 0;
  const add = value => { const bytes = typeof value === 'string' ? encoder.encode(value) : value; parts.push(bytes); position += bytes.length; };
  const object = (number, content) => { offsets[number] = position; add(`${number} 0 obj\n${content}\nendobj\n`); };
  add('%PDF-1.4\n');
  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  const pageRefs = pageData.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  object(2, `<< /Type /Pages /Kids [${pageRefs}] /Count ${pageData.length} >>`);
  for (let i = 0; i < pageData.length; i++) {
    const entry = pageData[i];
    const page = 3 + i * 3;
    const imageObject = page + 1;
    const contentObject = page + 2;
    object(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /XObject << /Im0 ${imageObject} 0 R >> >> /Contents ${contentObject} 0 R >>`);
    offsets[imageObject] = position;
    add(`${imageObject} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${entry.width} /Height ${entry.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${entry.bytes.length} >>\nstream\n`);
    add(entry.bytes);
    add('\nendstream\nendobj\n');
    const drawH = +(pageW * entry.height / entry.width).toFixed(2);
    const y = +(pageH - drawH).toFixed(2);
    const stream = `q\n${pageW} 0 0 ${drawH} 0 ${y} cm\n/Im0 Do\nQ\n`;
    const streamBytes = encoder.encode(stream);
    offsets[contentObject] = position;
    add(`${contentObject} 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n`);
    add(streamBytes);
    add('endstream\nendobj\n');
  }
  const xrefAt = position;
  add(`xref\n0 ${offsets.length}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) add(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  add(`trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`);
  return new Blob(parts, { type: 'application/pdf' });
}
