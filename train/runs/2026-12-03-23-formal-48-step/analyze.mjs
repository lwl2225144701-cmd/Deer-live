import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { analyze } from './run.mjs';

const dir = new URL('.', import.meta.url).pathname;
const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
const trajectories = readdirSync(dir).filter(name => name.startsWith('map-')).sort()
  .map(name => JSON.parse(readFileSync(join(dir, name, 'trajectory.json'), 'utf8')));
report.analysis = trajectories.map(analyze);
report.comparisons = ['map-east-danger', 'map-west-danger'].map(mapId => {
  const experience = report.analysis.find(row => row.mapId === mapId && row.groupId === 'experience');
  const control = report.analysis.find(row => row.mapId === mapId && row.groupId === 'control');
  const metric = name => ({ experience: experience?.[name] ?? null, control: control?.[name] ?? null,
    delta: experience && control && typeof experience[name] === 'number' && typeof control[name] === 'number' ? experience[name] - control[name] : null });
  return { mapId,
    metrics: { damagedLifeSteps: metric('damagedLifeSteps'), hazardEntries: metric('hazardEntries'), hungerCapSteps: metric('hungerCapSteps'),
      minHealth: metric('minHealth'), finalHealth: metric('finalHealth'), eats: metric('eats'), observedSteps: metric('observedSteps'),
      fallbacks: metric('fallbacks') },
    firstInjury: { experience: experience?.firstInjury ?? null, control: control?.firstInjury ?? null } };
});
report.analysisAt = new Date().toISOString();
writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report.comparisons, null, 2));
