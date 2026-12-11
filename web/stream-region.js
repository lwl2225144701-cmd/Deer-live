// Scene coordinates describe the visual ecology around the existing world places.
const paintedFloor = { left: -2, top: -3, right: 11.4, bottom: 10.7 };
let softenedFloor;

const trees = [
  ['oak', .16, .82, .33], ['oak', 1.02, .30, .27], ['sapling', 1.44, 1.28, .15],
  ['stream_old_grove', 2.85, 1.45, .55], ['pine', 2.82, -.80, .34],
  ['oak', 6.25, .05, .31], ['willow', 7.12, 1.13, .29], ['oak', 8.06, .23, .37],
  ['sapling', 7.78, 1.73, .15],
  ['oak', 1.26, 5.48, .37], ['oak', 2.06, 6.06, .34], ['pine', .42, 6.02, .31],
  ['sapling', 2.82, 5.76, .14],
  ['willow', 5.97, 6.18, .31], ['oak', 6.86, 6.69, .36], ['oak', 7.69, 6.13, .31],
  ['sapling', 7.9, 5.73, .17],
];

// Understory clusters leave both bridge approaches and the central meadow open.
const understory = [
  ['fern', .75, 1.33, .085], ['berry_empty', 1.52, 1.01, .085], ['flowers', 1.13, 1.65, .049],
  ['fern', 2.84, .05, .079], ['moss_rock', 2.47, .60, .060],
  ['berry_empty', 6.45, .73, .087], ['fern', 7.24, 1.56, .083], ['moss_rock', 7.92, 1.08, .074],
  ['flowers_pink', 7.03, 1.88, .059], ['grass', 8.2, 1.41, .060],
  ['moss_rock', 1.46, 5.08, .069], ['fern', 1.91, 5.38, .095], ['log', 2.3, 5.84, .077],
  ['berry_empty', 2.38, 5.28, .082], ['flowers', 2.77, 5.01, .065],
  ['fern', 6.41, 5.77, .074], ['log', 7.05, 6.18, .10], ['berry_empty', 7.34, 5.81, .082],
  ['fern', 7.77, 6.47, .076], ['flowers', 6.85, 5.37, .065], ['flowers_pink', 8.18, 5.65, .063],
  ['fence', 1.49, 1.98, .086], ['fence', .49, 2.25, .079],
  ['picnic_basket', 2.25, 2.55, .088], ['lantern_post', 3.55, 2.35, .145],
  ['flowers', 2.79, 2.20, .042], ['grass', 3.05, 2.94, .037],
  ['grass', 3.69, 3.24, .041], ['flowers', 6.19, 3.57, .049],
  ['grass', 7.05, 3.23, .043], ['flowers_pink', 7.76, 4.03, .059],
  ['lantern_post', 7.85, 2.55, .138],
  ['reeds', 4.47, .98, .088], ['moss_rock', 5.27, 1.46, .061], ['reeds', 5.65, 1.50, .076],
  ['lily_pads', 4.95, 1.38, .082],
  ['flowers_pink', 4.05, 2.16, .062], ['moss_rock', 4.65, 2.11, .050],
  ['reeds', 5.45, 2.65, .051], ['moss_rock', 5.69, 3.55, .062],
  ['reeds', 4.75, 3.85, .072], ['moss_rock', 5.19, 4.30, .078],
  ['lily_pads', 5.12, 4.48, .088],
  ['stream_bank_group', 5.97, 4.89, .22],
  ['flowers_pink', 4.43, 4.90, .061], ['moss_rock', 4.72, 5.47, .072],
  ['reeds', 4.18, 5.75, .087], ['reeds', 5.22, 6.25, .062],
  ['lily_pads', 4.72, 6.28, .085],
  ['fern', 4.47, 7.00, .078], ['flowers', 5.82, 7.29, .058],
];

export const streamDecor = [...trees, ...understory];
export const streamRipples = [[4.83, .9], [4.94, 1.84], [5.19, 3.93], [5.17, 4.72], [4.55, 6.11], [4.89,7.50]];

export function paintStreamFloor(ctx, image, width, height, point) {
  if (!image) return;
  if (softenedFloor?.source !== image) {
    const sheet = document.createElement('canvas');
    sheet.width = image.width;
    sheet.height = image.height;
    const c = sheet.getContext('2d');
    c.drawImage(image, 0, 0);
    c.globalCompositeOperation = 'destination-in';
    for (const vertical of [false, true]) {
      const gradient = c.createLinearGradient(0, 0, vertical ? 0 : sheet.width, vertical ? sheet.height : 0);
      gradient.addColorStop(0, '#0000');
      gradient.addColorStop(.13, '#000');
      gradient.addColorStop(.83, '#000');
      gradient.addColorStop(1, '#0000');
      c.fillStyle = gradient;
      c.fillRect(0, 0, sheet.width, sheet.height);
    }
    softenedFloor = { source: image, sheet };
  }
  const a = point(paintedFloor.left, paintedFloor.top);
  const b = point(paintedFloor.right, paintedFloor.bottom);
  ctx.drawImage(softenedFloor.sheet, a.x * width, a.y * height, (b.x - a.x) * width, (b.y - a.y) * height);
}

export function groundShade(ctx, x, y, radiusX, radiusY, color, angle = 0) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.scale(radiusX, radiusY);
  const shadow = ctx.createRadialGradient(0, 0, .12, 0, 0, 1);
  shadow.addColorStop(0, color);
  shadow.addColorStop(1, '#0000');
  ctx.fillStyle = shadow;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

export function paintStreamLight(ctx, width, height, point, tile) {
  const sun = point(3, 3.76);
  groundShade(ctx,sun.x*width,sun.y*height,tile*2.2,tile*1.0,'#f0d69752',.15);
  const east = point(7.1, 3.7);
  groundShade(ctx,east.x*width,east.y*height,tile*1.35,tile*.83,'#f8e4ad42',-.24);
  const shaft = point(3.6, 1.86);
  groundShade(ctx, shaft.x*width, shaft.y*height, tile*1.32, tile*.15, '#f8e5b15c', -.47);
  const bankLight = point(4.56, 2.94);
  groundShade(ctx, bankLight.x*width, bankLight.y*height, tile*.72, tile*.16,'#f9e7bc72',-.43);
  for (const [key, x, y, size] of trees) {
    const roots = point(x, y);
    const length = size * tile * 2.4;
    const px = roots.x * width;
    const py = roots.y * height;
    const shade = key === 'stream_old_grove' ? '#31493482' : '#3a4b386b';
    groundShade(ctx, px + length*.35, py + length*.23, length, length * .42,shade,.38);
    if (key !== 'sapling') {
      groundShade(ctx,px + length*.72,py + length*.46,length*.66,length*.26,'#4a594736',.28);
    }
  }
}
