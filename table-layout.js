// Paints over the ruling of a bordered table (long straight runs of ink), which OCR otherwise reads as
// letters and which can merge cells. Text strokes are far shorter than a rule.
function eraseRules(pixels, width, height) {
  const dark = (k) => (pixels[k] + pixels[k+1] + pixels[k+2]) / 3 < 200;
  const tall = Math.max(24, Math.min(120, height * 0.3)), wide = Math.max(40, Math.min(160, width * 0.3));
  const white = (x, y) => {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
      const k = 4 * (yy * width + xx);
      pixels[k] = pixels[k+1] = pixels[k+2] = 255;
    }
  };
  const marks = [];
  for (let x = 0; x < width; x++) {
    let run = 0;
    for (let y = 0; y <= height; y++) {
      if (y < height && dark(4 * (y * width + x))) { run++; continue; }
      if (run >= tall) for (let t = y - run; t < y; t++) marks.push(x, t);
      run = 0;
    }
  }
  for (let y = 0; y < height; y++) {
    let run = 0;
    for (let x = 0; x <= width; x++) {
      if (x < width && dark(4 * (y * width + x))) { run++; continue; }
      if (run >= wide) for (let t = x - run; t < x; t++) marks.push(t, y);
      run = 0;
    }
  }
  for (let i = 0; i < marks.length; i += 2) white(marks[i], marks[i+1]);
  return marks.length > 0;
}

// Look for a rectangular block of regularly spaced rows on light paper.
// Coordinates, not OCR reading order, determine which cells belong together.
function findTableLayout(pixels, width, height) {
  const regions = [{ x: 0, y: 0, w: width, h: height }];
  const step = Math.max(4, Math.ceil(Math.max(width, height) / 400));
  const nx = Math.floor(width / step), ny = Math.floor(height / step);
  const paper = new Uint8Array(nx * ny);
  for (let y = 0; y < ny; y++) for (let x = 0; x < nx; x++) {
    const k = 4 * (y * step * width + x * step);
    paper[y * nx + x] = Math.min(pixels[k], pixels[k+1], pixels[k+2]) >= 251;
  }
  // An embedded table often has its own white background inside a screenshot.
  for (let i = 0; i < paper.length; i++) {
    if (!paper[i]) continue;
    const queue = [i];
    paper[i] = 0;
    let left = nx, right = 0, top = ny, bottom = 0;
    for (let n = 0; n < queue.length; n++) {
      const p = queue[n], x = p % nx, y = Math.floor(p / nx);
      left = Math.min(x, left); right = Math.max(x, right);
      top = Math.min(y, top); bottom = Math.max(y, bottom);
      const neighbors = [x > 0 ? p-1 : -1, x+1 < nx ? p+1 : -1, p-nx, p+nx];
      for (const k of neighbors) if (paper[k]) { paper[k] = 0; queue.push(k); }
    }
    const w = (right-left+1)*step, h = (bottom-top+1)*step;
    if (w >= 100 && h >= 50 && w*h < 0.94*width*height && queue.length*step*step > 0.65*w*h) {
      regions.push({ x: Math.max(0, left*step-step), y: Math.max(0, top*step-step),
        w: Math.min(width-Math.max(0,left*step-step),w+2*step), h: Math.min(height-Math.max(0,top*step-step),h+2*step) });
    }
  }

  function spans(counts, gap) {
    const runs = [];
    let last = -Infinity;
    for (let i = 0; i < counts.length; i++) if (counts[i]) {
      if (i - last > gap + 1) runs.push([i,i]);
      else runs[runs.length-1][1] = i;
      last = i;
    }
    return runs;
  }
  for (const r of regions.sort((a,b) => a.w*a.h-b.w*b.h)) {
    const ink = (x,y) => {
      const k = 4*((r.y+y)*width+r.x+x);
      return (pixels[k]+pixels[k+1]+pixels[k+2])/3 < 178;
    };
    const columns = new Uint32Array(r.w);
    for (let y=0;y<r.h;y++) for (let x=0;x<r.w;x++) if (ink(x,y)) columns[x]++;
    const inkAt = (x,y) => columns[x] < r.h*0.55 && ink(x,y);
    const counts = new Uint32Array(r.h);
    for (let y=0;y<r.h;y++) {
      for (let x=0;x<r.w;x++) if (inkAt(x,y)) counts[y]++;
      if (counts[y] > r.w*0.8) counts[y]=0;
    }
    const bands = spans(counts, 1).map(([top,bottom]) => {
      const h = bottom-top+1, projection = new Uint16Array(r.w);
      for (let y=top;y<=bottom;y++) for(let x=0;x<r.w;x++) if(inkAt(x,y)) projection[x]++;
      const cells = spans(projection, Math.max(3, Math.round(h*0.65))).map(([a,b]) =>
        ({ x:r.x+a, y:r.y+top, w:b-a+1, h }));
      return { cells, top, bottom, h };
    }).filter(row => row.h >= 3);
    // Data occupy the bottom of the table. Reject an incomplete interior row.
    const last = bands.at(-1);
    if (!last || last.cells.length < 3 || last.cells.length > 10) continue;
    const rows = [last];
    for (let i=bands.length-2;i>=0;i--) {
      const row=bands[i], next=rows[0];
      if (row.cells.length !== last.cells.length || row.h > last.h*1.6 || row.h < last.h*0.6) break;
      if (!row.cells.every((c,j) => {
        const d=next.cells[j];
        return Math.min(Math.abs(c.x-d.x), Math.abs(c.x+c.w-d.x-d.w), Math.abs(c.x+c.w/2-d.x-d.w/2)) <= 1.8*last.h;
      })) break;
      rows.unshift(row);
    }
    // A one-line heading has the same height and columns as the data rows, so it was collected with them.
    // A table always starts with its headings: take the top row back as the header.
    if (bands.length === rows.length && rows.length >= 4) rows.shift();
    if (rows.length < 3 || rows.length > 100) continue;
    const header = bands.slice(0,bands.length-rows.length);
    if (!header.length || header.length > 6) continue;
    // A clipped/missing cell would otherwise make the top data rows look like headers.
    const pitch = rows[1].top-rows[0].top;
    if (rows.some((row,i) => i && Math.abs(row.top-rows[i-1].top-pitch) > Math.max(3,pitch*0.25))) continue;
    return { header:{x:r.x,y:r.y,w:r.w,h:header.at(-1).bottom+1}, rows:rows.map(row=>row.cells) };
  }
  return null;
}
