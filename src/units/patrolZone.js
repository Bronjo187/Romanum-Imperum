// @ts-check

import { SHIP_CLASSES } from './unitTypes.js';

/**
 * Reine 2D-Logik für dynamische See-Patrouillenzonen mit Küsten-Ausgleich (BFS).
 *
 * Determinismus-Garantie:
 * - KEIN Math.random().
 * - Stabile Tie-Breaker über Zellindex (row * cols + col).
 */

const ORTHO_DIRS = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/**
 * Berechnet das Patrouillen-Tile-Budget mit abnehmendem Grenzertrag für größere Flottillen.
 *
 * Formel: Math.round(basePatrolTiles * (1 + 0.3 * Math.sqrt(Math.max(0, shipCount - 1))) * areaMultiplier)
 *
 * @param {import('./unitTypes.js').ShipClassKey | import('./unitTypes.js').ShipClassSpec} shipClass
 * @param {number} [shipCount=1]
 * @param {number} [areaMultiplier=1]
 * @returns {number}
 */
export function computePatrolTileBudget(shipClass, shipCount = 1, areaMultiplier = 1) {
  const spec = typeof shipClass === 'string' ? SHIP_CLASSES[shipClass] : shipClass;
  if (!spec) {
    throw new Error(`Unbekannte Schiffsklasse: "${shipClass}"`);
  }
  const safeCount = Math.max(1, Math.floor(Number.isFinite(shipCount) ? shipCount : 1));
  const safeMult = Number.isFinite(areaMultiplier) && areaMultiplier > 0 ? areaMultiplier : 1;
  return Math.round(spec.basePatrolTiles * (1 + 0.3 * Math.sqrt(Math.max(0, safeCount - 1))) * safeMult);
}

/**
 * O(1)-Prüfung, ob ein 2D-Tile innerhalb der aktiven Patrouillenzone einer Einheit liegt
 * (Vorbereitung für das Abfangen von Piraten in Schritt 5).
 *
 * @param {import('./unitTypes.js').UnitEntity | null | undefined} unit
 * @param {number} col
 * @param {number} row
 * @returns {boolean}
 */
export function isTileInPatrolZone(unit, col, row) {
  if (!unit || !unit.patrolZone || !unit.patrolZone.tileKeys) {
    return false;
  }
  return unit.patrolZone.tileKeys.has(`${col},${row}`);
}

/**
 * Deterministischer Min-Heap sortiert nach (distSq, nodeIdx) für die BFS-Expansion.
 */
class DistanceMinHeap {
  /** @param {number} capacity */
  constructor(capacity) {
    this._nodes = new Int32Array(capacity);
    this._distSq = new Int32Array(capacity);
    this.size = 0;
  }

  /**
   * @param {number} nodeIdx
   * @param {number} distSq
   */
  push(nodeIdx, distSq) {
    let i = this.size++;
    this._nodes[i] = nodeIdx;
    this._distSq[i] = distSq;

    while (i > 0) {
      const parent = (i - 1) >> 1;
      const pDist = this._distSq[parent];
      if (pDist < distSq || (pDist === distSq && this._nodes[parent] <= nodeIdx)) {
        break;
      }
      this._nodes[i] = this._nodes[parent];
      this._distSq[i] = pDist;
      i = parent;
    }
    this._nodes[i] = nodeIdx;
    this._distSq[i] = distSq;
  }

  /** @returns {number} */
  pop() {
    const top = this._nodes[0];
    const lastIdx = --this.size;
    if (lastIdx > 0) {
      const lastNode = this._nodes[lastIdx];
      const lastDist = this._distSq[lastIdx];
      let i = 0;
      const half = lastIdx >> 1;

      while (i < half) {
        let left = (i << 1) + 1;
        let right = left + 1;
        let smallest = left;

        if (right < lastIdx) {
          const rDist = this._distSq[right];
          const lDist = this._distSq[left];
          if (rDist < lDist || (rDist === lDist && this._nodes[right] < this._nodes[left])) {
            smallest = right;
          }
        }

        const sDist = this._distSq[smallest];
        if (lastDist < sDist || (lastDist === sDist && lastNode <= this._nodes[smallest])) {
          break;
        }
        this._nodes[i] = this._nodes[smallest];
        this._distSq[i] = sDist;
        i = smallest;
      }
      this._nodes[i] = lastNode;
      this._distSq[i] = lastDist;
    }
    return top;
  }
}

/**
 * Wählt deterministisch 3 bis 4 gut verteilte Patrouillen-Wegpunkte innerhalb der Zone
 * per Farthest-Point-Sampling (ohne Math.random) und ordnet sie im Uhrzeigersinn um den
 * Schwerpunkt, damit die Flottille die gesamte verformte Fläche sauber abfährt.
 *
 * @param {Array<{ col: number, row: number }>} tiles
 * @param {number} centerCol
 * @param {number} centerRow
 * @returns {Array<{ col: number, row: number }>}
 */
function selectDeterministicWaypoints(tiles, centerCol, centerRow) {
  const n = tiles.length;
  if (n === 0) return [];
  if (n <= 4) {
    return tiles.map((t) => ({ col: t.col, row: t.row }));
  }

  const desiredCount = n >= 16 ? 4 : 3;
  /** @type {Array<{ col: number, row: number }>} */
  const chosen = [];
  const used = new Uint8Array(n);

  // 1) Erster Wegpunkt: am weitesten vom Zentrum entfernter Punkt (bei Küste ein Ende des Korridors)
  let bestIdx = 0;
  let bestDistSq = -1;
  for (let i = 0; i < n; i++) {
    const dc = tiles[i].col - centerCol;
    const dr = tiles[i].row - centerRow;
    const dSq = dc * dc + dr * dr;
    if (dSq > bestDistSq) {
      bestDistSq = dSq;
      bestIdx = i;
    }
  }
  used[bestIdx] = 1;
  chosen.push({ col: tiles[bestIdx].col, row: tiles[bestIdx].row });

  // 2..k) Farthest-Point-Sampling: Punkt mit größtem Minimalabstand zu allen bisherigen Wegpunkten
  while (chosen.length < desiredCount) {
    let farIdx = -1;
    let farMinDistSq = -1;

    for (let i = 0; i < n; i++) {
      if (used[i]) continue;
      const t = tiles[i];
      let minDistSq = Infinity;
      for (let j = 0; j < chosen.length; j++) {
        const dc = t.col - chosen[j].col;
        const dr = t.row - chosen[j].row;
        const dSq = dc * dc + dr * dr;
        if (dSq < minDistSq) minDistSq = dSq;
      }
      if (minDistSq > farMinDistSq) {
        farMinDistSq = minDistSq;
        farIdx = i;
      }
    }

    if (farIdx === -1) break;
    used[farIdx] = 1;
    chosen.push({ col: tiles[farIdx].col, row: tiles[farIdx].row });
  }

  // Schwerpunkt der gewählten Wegpunkte für kreuzungsfreie Rundkurs-Sortierung
  let sumC = 0;
  let sumR = 0;
  for (let i = 0; i < chosen.length; i++) {
    sumC += chosen[i].col;
    sumR += chosen[i].row;
  }
  const meanC = sumC / chosen.length;
  const meanR = sumR / chosen.length;

  chosen.sort((a, b) => {
    const angA = Math.atan2(a.row - meanR, a.col - meanC);
    const angB = Math.atan2(b.row - meanR, b.col - meanC);
    if (angA !== angB) return angA - angB;
    return a.row !== b.row ? a.row - b.row : a.col - b.col;
  });

  return chosen;
}

/**
 * Berechnet eine dynamische See-Patrouillenfläche per distanzsortierter BFS:
 * - Auf offenem Meer entsteht eine natürliche runde Fläche mit exakt tileBudget See-Tiles.
 * - An einer Küste blockiert das Land eine Seite; die Expansion fließt automatisch
 *   entlang der Küste weiter, bis exakt tileBudget See-Tiles ausgeglichen sind.
 *
 * @param {import('../map/mapGrid.js').MapGrid} mapGrid
 * @param {number} centerCol
 * @param {number} centerRow
 * @param {number} tileBudget
 * @returns {{ ok: true, zone: import('./unitTypes.js').PatrolZone } | { ok: false, reason: 'impassable' }}
 */
export function computePatrolZone(mapGrid, centerCol, centerRow, tileBudget) {
  const cCol = Math.round(centerCol);
  const cRow = Math.round(centerRow);

  if (!mapGrid.isPassable(cCol, cRow, 'sea')) {
    return { ok: false, reason: 'impassable' };
  }

  const budget = Math.max(1, Math.floor(Number.isFinite(tileBudget) ? tileBudget : 1));
  const cols = mapGrid.cols;
  const rows = mapGrid.rows;
  const total = cols * rows;

  const visited = new Uint8Array(total);
  const heap = new DistanceMinHeap(Math.min(total, budget * 6 + 64));

  const startIdx = cRow * cols + cCol;
  visited[startIdx] = 1;
  heap.push(startIdx, 0);

  /** @type {Array<{ col: number, row: number }>} */
  const tiles = [];
  /** @type {Set<string>} */
  const tileKeys = new Set();

  while (heap.size > 0 && tiles.length < budget) {
    const curIdx = heap.pop();
    const curCol = curIdx % cols;
    const curRow = (curIdx - curCol) / cols;

    tiles.push({ col: curCol, row: curRow });
    tileKeys.add(`${curCol},${curRow}`);

    if (tiles.length >= budget) break;

    for (let d = 0; d < 4; d++) {
      const nextCol = curCol + ORTHO_DIRS[d][0];
      const nextRow = curRow + ORTHO_DIRS[d][1];
      if (!mapGrid.isPassable(nextCol, nextRow, 'sea')) continue;

      const nextIdx = nextRow * cols + nextCol;
      if (visited[nextIdx]) continue;

      visited[nextIdx] = 1;
      const dc = nextCol - cCol;
      const dr = nextRow - cRow;
      heap.push(nextIdx, dc * dc + dr * dr);
    }
  }

  const waypoints = selectDeterministicWaypoints(tiles, cCol, cRow);

  return {
    ok: true,
    zone: {
      center: { col: cCol, row: cRow },
      tileBudget: budget,
      tiles,
      tileKeys,
      waypoints,
      waypointIndex: 0,
    },
  };
}
