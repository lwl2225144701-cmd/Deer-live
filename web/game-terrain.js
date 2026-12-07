import { paintStreamFloor } from './stream-region.js';

let terrainLayer, edgeLayer, cachedProjection;
const mirroredTextures = new WeakMap();

function seamlessTexture(image) {
  if (mirroredTextures.has(image)) return mirroredTextures.get(image);
  const sheet = document.createElement('canvas');
  sheet.width = image.width * 2;
  sheet.height = image.height * 2;
  const ctx = sheet.getContext('2d');
  for (const row of [0, 1]) {
    for (const column of [0, 1]) {
      ctx.setTransform(column ? -1 : 1, 0, 0, row ? -1 : 1,
        column * sheet.width, row * sheet.height);
      ctx.drawImage(image, 0, 0);
    }
  }
  mirroredTextures.set(image, sheet);
  return sheet;
}

// All painted surfaces are anchored to the same world coordinates as the deer.
export function drawGameTerrain(ctx, art, width, height, point) {
  const origin = point(0, 0);
  const step = point(1, 1);
  const cacheKey = [width, height, origin.x, origin.y, step.x, step.y].join(',');
  if (cachedProjection === cacheKey) {
    ctx.drawImage(terrainLayer, 0, 0, width, height);
    return;
  }
  const destination = ctx;
  terrainLayer ??= document.createElement('canvas');
  edgeLayer ??= document.createElement('canvas');
  for (const layer of [terrainLayer, edgeLayer]) {
    if (layer.width !== Math.ceil(width)) layer.width = Math.ceil(width);
    if (layer.height !== Math.ceil(height)) layer.height = Math.ceil(height);
  }
  ctx = terrainLayer.getContext('2d');
  const edges = edgeLayer.getContext('2d');
  const tileWidth = (step.x - origin.x) * width;
  const tileHeight = (step.y - origin.y) * height;
  const pixel = (x, y) => {
    const p = point(x, y);
    return [p.x * width, p.y * height];
  };

  function texture(key, size = 4.4) {
    const image = art[key][0];
    const pattern = ctx.createPattern(seamlessTexture(image), 'repeat');
    pattern.setTransform(new DOMMatrix()
      .translate(origin.x * width, origin.y * height)
      .scale(tileWidth * size / image.width, tileHeight * size / image.height));
    return pattern;
  }

  function area(key, coordinates, { feather = .27, opacity = 1, smooth = false, textureSize = 4.4 } = {}) {
    edges.clearRect(0, 0, width, height);
    edges.save();
    edges.filter = `blur(${Math.max(1, tileWidth * feather)}px)`;
    edges.beginPath();
    const points = coordinates.map(([x, y]) => pixel(x, y));
    if (smooth) {
      const middle = (a,b) => [(a[0]+b[0])/2, (a[1]+b[1])/2];
      edges.moveTo(...middle(points.at(-1), points[0]));
      points.forEach((p,index) => edges.quadraticCurveTo(...p, ...middle(p,points[(index+1)%points.length])));
    } else {
      edges.moveTo(...points[0]);
      for (const p of points.slice(1)) edges.lineTo(...p);
    }
    edges.closePath();
    edges.fillStyle = '#fff';
    edges.fill();
    edges.filter = 'none';
    edges.globalCompositeOperation = 'source-in';
    edges.fillStyle = texture(key, textureSize);
    edges.fillRect(0, 0, width, height);
    edges.restore();
    ctx.save();
    ctx.globalAlpha = opacity;
    ctx.drawImage(edgeLayer, 0, 0);
    ctx.restore();
  }

  function path(key, coordinates, lineWidth, feather = 0, opacity = 1, textureSize = 4.4) {
    ctx.save();
    if (feather) ctx.filter = `blur(${tileWidth * feather}px)`;
    ctx.globalAlpha = opacity;
    ctx.beginPath();
    const points = coordinates.map(([x, y]) => pixel(x, y));
    ctx.moveTo(...points[0]);
    for (let i = 1; i < points.length - 1; i++) {
      const [x, y] = points[i];
      const [nextX, nextY] = points[i + 1];
      ctx.quadraticCurveTo(x, y, (x + nextX) / 2, (y + nextY) / 2);
    }
    ctx.lineTo(...points.at(-1));
    ctx.strokeStyle = texture(key, textureSize);
    ctx.lineWidth = tileHeight * lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();
  }

  ctx.fillStyle = texture('ground_lawn');
  ctx.fillRect(0, 0, width, height);

  area('ground_grass', [[6.1,-15], [16,-15], [15.8,0], [16.8,3.8], [16,6.3], [17,30],
    [6.6,30], [7.5,7], [6.5,5], [7.1,3], [6.3,1]]);
  area('ground_pine', [[11.4,-15], [16,-15], [15.8,0], [16.8,3.8], [16,6.3], [17,30],
    [11.9,30], [12.5,8], [11.7,6], [12.4,3.8], [11.3,1]]);
  area('ground_rock', [[16,-15], [19.3,-15], [18.8,0], [19,2.8], [18.2,5.7], [19.4,30],
    [17,30], [16,6.3], [16.8,3.8], [15.8,0]]);

  paintStreamFloor(ctx, art.stream_floor?.[0], width, height, point);
  const river = [
    [2.0,-8,.30,.37], [3.35,-1.7,.48,.38], [4.38,.10,.58,.42], [5.05,1.40,.39,.43],
    [5.10,2.20,.30,.40], [4.92,3.05,.36,.40], [5.33,4.34,.48,.60],
    [5.06,5.27,.51,.39], [4.41,6.48,.51,.33], [4.88,7.85,.33,.52], [6.02,9.48,.48,.52], [6.2,20,.40,.42],
  ];
  const shape = (margin, insetEast = 0) => [
    ...river.map(([x,y,west]) => [x-west-margin,y]),
    ...river.slice().reverse().map(([x,y,,east]) => [x+east+margin-insetEast,y]),
  ];
  area('ground_grass', shape(.24), { feather: .10, opacity: .61, smooth: true });
  area('ground_water', shape(.10), { feather: .032, opacity: .73, smooth: true, textureSize: 2.9 });
  area('ground_water', shape(-.035,.035), { feather: .032, smooth: true, textureSize: 3.8 });

  const trail = [[-4,2.8], [1,2.4], [2.1,2.2], [4.19,3], [5,3], [5.68,3.08],
    [8.4,3.87], [10.6,3.48], [12.5,4.18], [14.3,3.45], [15.65,3.5],
    [17.2,3.25], [18.75,4.36], [20.8,4.05], [24,4.6]];
  for (const segment of [trail.slice(0, 4), trail.slice(5)]) {
    path('ground_dirt', segment, .63, .065, .52, 2.8);
    path('ground_dirt', segment, .43, .014, .86, 2.6);
  }
  cachedProjection = cacheKey;
  destination.drawImage(terrainLayer, 0, 0, width, height);
}
