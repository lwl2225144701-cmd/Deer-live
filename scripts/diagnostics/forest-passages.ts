// Cross-check the same maps and legal strikes against the actual Godot scene.
// node scripts/diagnostics/forest-passages.ts > /tmp/passages.json
import { readFileSync } from 'node:fs';
import { channel, canStep, clearLine, footing } from '../../src/world/passage.ts';
import { generateProceduralForest, terrainFromPlaces } from '../../src/world/procedural-forest.ts';
import type { WorldSettings } from '../../src/config/settings.ts';

const fixed: WorldSettings = JSON.parse(readFileSync('config/world-forest-expedition.json','utf8'));
function cases(map: WorldSettings) {
  const links: number[][] = [];
  for (let y=0;y<map.height;y++) for (let x=0;x<map.width;x++) {
    if (footing(map,x,y)==='deep') continue;
    for (const [dx,dy] of [[1,0],[0,1]]) {
      const a={x,y}, b={x:x+dx,y:y+dy};
      if (b.x>=map.width || b.y>=map.height || !canStep(map,a,b)) continue;
      links.push([x,y,b.x,b.y,Number(clearLine(map,a,b,true) && clearLine(map,a,b))]);
    }
  }
  return {world:{...map,agent:{x:9,y:3},tick:0},terrainView:terrainFromPlaces(map),passageView:channel(map),links};
}
console.log(JSON.stringify([fixed,...[2028,2029].map(seed=>generateProceduralForest({seed}).world)].map(cases)));
