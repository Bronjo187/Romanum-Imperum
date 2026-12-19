// @ts-check

import { TIME_CONFIG } from '../time/timeConfig.js';
import {
  INITIAL_UNIT_SPAWNS,
  LAND_CLASSES,
  SHIP_CLASSES,
  UNIT_TYPES,
  applyLandClassStats,
  applyShipClassStats,
} from './unitTypes.js';
import { findPathAStar } from './pathfinding.js';
import {
  computePatrolTileBudget,
  computePatrolZone,
  isTileInPatrolZone,
} from './patrolZone.js';
import { detachUnitFromHero, getUnitHeroBonuses } from '../gameplay/heroesModule.js';
import { getResearchBonuses } from '../gameplay/researchModule.js';

export { applyShipClassStats, computePatrolTileBudget, computePatrolZone, isTileInPatrolZone };

/** Deterministische Einschiffungsdauer in Basis-Ticks: am Seehafen 6× schneller als an wilder Küste */
export const EMBARK_TICKS_PORT = 2;
export const EMBARK_TICKS_BEACH = 12;

/** @type {UnitsModule | null} */
let activeUnitsModule = null;

/**
 * Schätzt die verbleibende Reisezeit einer Einheit in Spieltagen anhand
 * der restlichen Wegpunkte und speedTilesPerDay.
 *
 * @param {import('./unitTypes.js').UnitEntity | null | undefined} unit
 * @param {any} [gameState=null]
 * @returns {number}
 */
export function estimateEtaDays(unit, gameState = null) {
  if (
    !unit ||
    (unit.state !== 'moving' && unit.state !== 'patrolling' && unit.state !== 'intercepting') ||
    !unit.path ||
    unit.pathIndex >= unit.path.length
  ) {
    return 0;
  }
  const speedMult = gameState ? getUnitHeroBonuses(gameState, unit).speedMult : 1.0;
  const effectiveSpeed = unit.speedTilesPerDay * speedMult;
  if (effectiveSpeed <= 0) return Infinity;

  let totalDist = 0;
  let px = unit.currPos.x;
  let py = unit.currPos.y;
  const path = unit.path;
  const len = path.length;

  for (let i = unit.pathIndex; i < len; i++) {
    const wp = path[i];
    const dx = wp.col - px;
    const dy = wp.row - py;
    totalDist += Math.hypot(dx, dy);
    px = wp.col;
    py = wp.row;
  }

  return totalDist / effectiveSpeed;
}

/**
 * Einheiten-Modul (Schritt 3A: Reine 2D-Einheiten-Logik, gecachtes A*, Basis-Tick-Bewegung).
 *
 * Performance- & Determinismus-Garantien:
 * - Einheiten werden stabil aufsteigend nach ID gespeichert und iteriert.
 * - Keine Array-/Objekt-Allokationen in der Basis-Tick-Schleife (klassische for-Schleifen).
 * - A*-Wegfindung wird ausschließlich EINMALIG in issueMoveOrder() berechnet und gecacht.
 */
export class UnitsModule {
  /**
   * @param {object} params
   * @param {import('../state/gameState.js').GameState} params.gameState
   * @param {import('../core/eventBus.js').EventBus} params.eventBus
   * @param {import('../map/mapGrid.js').MapGrid} [params.mapGrid]
   * @param {boolean} [params.autoSpawn=true]
   */
  constructor({ gameState, eventBus, mapGrid = null, autoSpawn = true }) {
    this._gameState = gameState;
    this._eventBus = eventBus;
    /** @type {import('../map/mapGrid.js').MapGrid | null} */
    this._mapGrid = mapGrid;

    /** Stabil nach ID sortiertes Einheiten-Array (für zero-GC Basis-Tick-Iteration) */
    /** @type {Array<import('./unitTypes.js').UnitEntity>} */
    this._units = [];
    /** Schneller O(1)-Lookup per ID */
    /** @type {Map<number, import('./unitTypes.js').UnitEntity>} */
    this._unitsById = new Map();
    this._nextUnitId = 1;

    // Direkte Referenz im zentralen GameState (keine Kopie pro Frame)
    this._gameState.units.entities = this._units;

    activeUnitsModule = this;

    this._bindEvents();

    if (autoSpawn && this._mapGrid) {
      this.spawnInitialUnits();
    }
  }

  /**
   * Verknüpft das 2D-MapGrid (falls nachträglich übergeben).
   * @param {import('../map/mapGrid.js').MapGrid} mapGrid
   */
  setMapGrid(mapGrid) {
    this._mapGrid = mapGrid;
  }

  _bindEvents() {
    this._eventBus.on('time:baseTick', () => {
      this._onBaseTick();
    });

    this._eventBus.on('time:dayTick', () => {
      this._onDayTick();
    });

    this._eventBus.on('time:politicalTick', () => {
      this._onPoliticalTick();
    });
  }

  /**
   * Spawnt eine generische, datengetriebene Einheit auf einem validierten 2D-Tile.
   *
   * @param {object} spec
   * @param {number} [spec.id]
   * @param {string} spec.name
   * @param {string} [spec.faction='rome']
   * @param {import('./unitTypes.js').UnitAllegiance} [spec.allegiance='senate']
   * @param {import('./unitTypes.js').UnitTypeKey} spec.type
   * @param {import('./unitTypes.js').ShipClassKey} [spec.shipClass]
   * @param {number} [spec.shipCount]
   * @param {import('./unitTypes.js').LandClassKey} [spec.landClass]
   * @param {string | null} [spec.heroId]
   * @param {number} spec.col
   * @param {number} spec.row
   * @returns {import('./unitTypes.js').UnitEntity}
   */
  spawnUnit({
    id,
    name,
    faction = 'rome',
    allegiance = 'senate',
    type,
    shipClass,
    shipCount,
    landClass,
    heroId = null,
    col,
    row,
  }) {
    const template = UNIT_TYPES[type];
    if (!template) {
      throw new Error(`Unbekannter Einheitentyp: "${type}"`);
    }

    const tileCol = Math.round(col);
    const tileRow = Math.round(row);

    if (this._mapGrid && !this._mapGrid.isPassable(tileCol, tileRow, template.domain)) {
      throw new Error(
        `Ungültiger Spawn für "${name}" (${template.domain}) auf Tile (${tileCol}, ${tileRow})`
      );
    }

    /** @type {import('./unitTypes.js').ShipClassKey | null} */
    let resolvedShipClass = null;
    let resolvedShipCount = 0;
    /** @type {import('./unitTypes.js').LandClassKey | null} */
    let resolvedLandClass = null;
    let speedTilesPerDay = template.speedTilesPerDay;

    if (template.type === 'fleet') {
      const classKey = shipClass || template.defaultShipClass || 'trireme';
      const classSpec = SHIP_CLASSES[classKey];
      if (!classSpec) {
        throw new Error(`Unbekannte Schiffsklasse: "${classKey}"`);
      }
      if (classSpec.isPoolOnly) {
        throw new Error(
          `Schiffsklasse "${classKey}" ist eine reine Pool-Einheit (Fähre) und spawnt nicht auf der Karte.`
        );
      }
      resolvedShipClass = classSpec.key;
      resolvedShipCount = Math.max(1, Math.floor(Number.isFinite(shipCount) ? /** @type {number} */ (shipCount) : 1));
      speedTilesPerDay = classSpec.speedTilesPerDay;
    }

    if (template.domain === 'land' && (landClass || template.defaultLandClass)) {
      const landKey = landClass || template.defaultLandClass;
      if (landKey) {
        const landSpec = LAND_CLASSES[landKey];
        if (!landSpec) {
          throw new Error(`Unbekannte Land-Truppenklasse: "${landKey}"`);
        }
        resolvedLandClass = landSpec.key;
        speedTilesPerDay = landSpec.speedTilesPerDay;
      }
    }

    const unitId = typeof id === 'number' ? id : this._nextUnitId;
    if (unitId >= this._nextUnitId) {
      this._nextUnitId = unitId + 1;
    }

    const transportCost =
      typeof template.transportCost === 'number' ? Math.max(0, template.transportCost) : 0;

    /** @type {import('./unitTypes.js').UnitEntity} */
    const unit = {
      id: unitId,
      name,
      faction,
      allegiance: allegiance === 'personal' ? 'personal' : 'senate',
      type: template.type,
      domain: template.domain,
      shipClass: resolvedShipClass,
      shipCount: resolvedShipCount,
      landClass: resolvedLandClass,
      cohortWeight: 0,
      heroId: heroId ?? null,
      speedTilesPerDay,
      visionRadius: template.visionRadius,
      transportCost,
      isEmbarked: false,
      embarkedTransports: 0,
      embarkReadyAtTick: 0,
      embarkingAtPort: false,
      hp: template.maxHp,
      maxHp: template.maxHp,
      attack: template.attack,
      upkeepPerDay: typeof template.upkeepPerDay === 'number' ? template.upkeepPerDay : 0,
      upkeepGrainPerDay: typeof template.upkeepGrainPerDay === 'number' ? template.upkeepGrainPerDay : 0,
      combatState: 'none',
      interceptTargetId: null,
      targetId: null,
      conquestMode: null,
      alive: true,
      nextRepathAtTick: 0,
      nextCombatAtTick: 0,
      lastTargetCol: -1,
      lastTargetRow: -1,
      prevPos: { x: tileCol, y: tileRow },
      currPos: { x: tileCol, y: tileRow },
      currentTile: { col: tileCol, row: tileRow },
      movedTile: false,
      fogDirty: false,
      path: [],
      pathIndex: 0,
      state: 'idle',
      formingUntilBaseTick: 0,
      patrolZone: null,
      patrolRoute: null,
    };

    if (template.type === 'fleet' && resolvedShipClass) {
      applyShipClassStats(unit, resolvedShipClass, {
        isNew: true,
        gameState: this._gameState,
      });
    } else if (resolvedLandClass) {
      applyLandClassStats(unit, resolvedLandClass, {
        isNew: true,
        gameState: this._gameState,
      });
    }

    this._unitsById.set(unit.id, unit);
    this._units.push(unit);
    // Stabile, deterministische Reihenfolge nach ID sicherstellen
    this._units.sort((a, b) => a.id - b.id);

    if (this._eventBus) {
      this._eventBus.emit('units:spawned', { unitId: unit.id, faction: unit.faction });
    }

    return unit;
  }

  /**
   * Stellt sicher, dass der Fähren-Pool einer Fraktion initialisiert ist.
   * @param {string} factionId
   * @returns {{ total: number, inUse: number }}
   */
  _ensureTransportPool(factionId) {
    const factions = this._gameState.factions;
    if (!factions[factionId]) {
      factions[factionId] = {
        id: factionId,
        name: factionId,
        transports: { total: 0, inUse: 0 },
      };
    }
    if (!factions[factionId].transports) {
      factions[factionId].transports = { total: 0, inUse: 0 };
    }
    return factions[factionId].transports;
  }

  /**
   * Gibt den aktuellen Fähren-Pool (Gesamt, im Einsatz, frei) einer Fraktion zurück.
   * @param {string} [factionId='rome']
   * @returns {{ total: number, inUse: number, available: number }}
   */
  getTransportPool(factionId = 'rome') {
    const pool = this._ensureTransportPool(factionId);
    const total = Math.max(0, Math.floor(pool.total || 0));
    const inUse = Math.max(0, Math.min(total, Math.floor(pool.inUse || 0)));
    return {
      total,
      inUse,
      available: Math.max(0, total - inUse),
    };
  }

  /**
   * Fügt einer Fraktion fertiggestellte Transportschiffe (Fähren) zum Pool hinzu.
   * @param {string} factionId
   * @param {number} [count=1]
   * @returns {{ total: number, inUse: number, available: number }}
   */
  addTransports(factionId, count = 1) {
    const delta = Math.max(0, Math.floor(count));
    const pool = this._ensureTransportPool(factionId);
    if (delta > 0) {
      pool.total = Math.max(0, Math.floor(pool.total || 0)) + delta;
    }
    const snapshot = this.getTransportPool(factionId);
    if (this._eventBus) {
      this._eventBus.emit('transports:changed', {
        faction: factionId,
        total: snapshot.total,
        inUse: snapshot.inUse,
        available: snapshot.available,
      });
    }
    return snapshot;
  }

  /**
   * Reserviert `count` freie Fähren beim Einschiffen einer Land-Einheit.
   * @param {string} factionId
   * @param {number} count
   * @returns {boolean}
   */
  _reserveTransports(factionId, count) {
    const needed = Math.max(1, Math.floor(count || 1));
    const pool = this._ensureTransportPool(factionId);
    const available = Math.max(0, pool.total - pool.inUse);
    if (available < needed) {
      return false;
    }
    pool.inUse += needed;
    if (this._eventBus) {
      this._eventBus.emit('transports:changed', {
        faction: factionId,
        total: pool.total,
        inUse: pool.inUse,
        available: Math.max(0, pool.total - pool.inUse),
      });
    }
    return true;
  }

  /**
   * Gibt gebundene Fähren beim Ausschiffen frei (oder vernichtet sie beim Untergang auf See).
   * @param {string} factionId
   * @param {number} count
   * @param {{ destroyTransports?: boolean }} [opts]
   */
  _releaseTransports(factionId, count, { destroyTransports = false } = {}) {
    const qty = Math.max(0, Math.floor(count || 0));
    if (qty <= 0) return;
    const pool = this._ensureTransportPool(factionId);
    pool.inUse = Math.max(0, pool.inUse - qty);
    if (destroyTransports) {
      pool.total = Math.max(pool.inUse, pool.total - qty);
    }
    if (this._eventBus) {
      this._eventBus.emit('transports:changed', {
        faction: factionId,
        total: pool.total,
        inUse: pool.inUse,
        available: Math.max(0, pool.total - pool.inUse),
      });
    }
  }

  /**
   * Entfernt eine besiegte oder abgeschlossene Einheit sauber aus der aktiven Liste
   * (stabile ID-Reihenfolge bleibt erhalten) und benachrichtigt den Kriegsnebel.
   * @param {number} unitId
   * @returns {boolean}
   */
  removeUnit(unitId) {
    const unit = this._unitsById.get(unitId);
    if (!unit) return false;

    if (unit.isEmbarked && unit.embarkedTransports > 0) {
      this._releaseTransports(unit.faction, unit.embarkedTransports, { destroyTransports: true });
      unit.isEmbarked = false;
      unit.embarkedTransports = 0;
    } else if (unit.embarkReadyAtTick > 0 && unit.embarkedTransports > 0) {
      this._releaseTransports(unit.faction, unit.embarkedTransports, { destroyTransports: false });
      unit.embarkedTransports = 0;
    }
    unit.embarkReadyAtTick = 0;
    unit.embarkingAtPort = false;

    unit.alive = false;
    unit.combatState = 'none';
    unit.interceptTargetId = null;
    unit.targetId = null;
    unit.conquestMode = null;
    unit.patrolZone = null;
    unit.patrolRoute = null;
    unit.path.length = 0;
    unit.pathIndex = 0;
    unit.state = 'idle';
    unit.formingUntilBaseTick = 0;

    detachUnitFromHero(this._gameState, unit);

    this._unitsById.delete(unitId);
    for (let i = 0; i < this._units.length; i++) {
      if (this._units[i].id === unitId) {
        this._units.splice(i, 1);
        break;
      }
    }

    if (this._eventBus) {
      this._eventBus.emit('units:removed', { unitId: unit.id, faction: unit.faction, type: unit.type });
    }
    return true;
  }

  /**
   * Löst eine eigene Einheit sauber auf (DISBAND_UNIT):
   * - Keine Verluste (`romanUnitsLost`), kein Senats-/Volks-Malus, kein Respawn.
   * - Löst ggf. Heldenzuweisung auf, gibt gebundene Fähren frei, setzt fogDirty = true
   *   und entfernt die Einheit aus aktiver Liste & Auswahl.
   *
   * @param {number} unitId
   * @param {string} [factionId='rome']
   * @returns {{ ok: true, unitId: number, name: string, type: string, domain: string } | { ok: false, reason: string }}
   */
  disbandUnit(unitId, factionId = 'rome') {
    const unit = this._unitsById.get(unitId);
    if (!unit || unit.alive === false) {
      return { ok: false, reason: 'Einheit nicht gefunden' };
    }
    if (unit.faction !== factionId || unit.faction !== 'rome') {
      return { ok: false, reason: 'Ungültige Fraktion' };
    }
    if (unit.combatState && unit.combatState !== 'none') {
      return { ok: false, reason: 'Im Gefecht nicht auflösbar' };
    }

    // Eingeschiffte Land-Einheit gibt ihre Fähren beim Auflösen wieder frei (kein Verlust)
    if (unit.isEmbarked && unit.embarkedTransports > 0) {
      this._disembarkUnit(unit);
    }

    const unitName = unit.name;
    const unitType = unit.type;
    const unitDomain = unit.domain;
    const unitFaction = unit.faction;

    this.removeUnit(unit.id);

    // Auswahl im GameState bereinigen (falls ohne UnitInput / im Headless-Test genutzt)
    if (this._gameState?.units) {
      if (this._gameState.units.selectedUnitId === unitId) {
        this._gameState.units.selectedUnitId = null;
      }
      if (Array.isArray(this._gameState.units.selectedUnitIds)) {
        const selIdx = this._gameState.units.selectedUnitIds.indexOf(unitId);
        if (selIdx !== -1) {
          this._gameState.units.selectedUnitIds.splice(selIdx, 1);
        }
      }
    }

    // Sichtquelle entfällt -> Kriegsnebel explizit als dirty markieren
    const fogState = this._gameState?.factions?.[unitFaction]?.fogOfWar;
    if (fogState) {
      fogState.fogDirty = true;
    }

    if (this._eventBus) {
      this._eventBus.emit('units:disbanded', {
        unitId,
        faction: unitFaction,
        name: unitName,
        type: unitType,
        domain: unitDomain,
      });
    }

    return {
      ok: true,
      unitId,
      name: unitName,
      type: unitType,
      domain: unitDomain,
    };
  }

  /**
   * Spawnt die 2 Start-Einheiten exakt auf den geprüften POIs aus Schritt 2B:
   * 1. Legio I Italica (id: 1, land) am POI "rome"
   * 2. Classis Tyrrhena (id: 2, sea) am POI "ostiaPort"
   */
  spawnInitialUnits() {
    if (!this._mapGrid) {
      throw new Error('UnitsModule.spawnInitialUnits() benötigt ein initialisiertes MapGrid.');
    }

    this._units.length = 0;
    this._unitsById.clear();
    this._nextUnitId = 1;

    for (let i = 0; i < INITIAL_UNIT_SPAWNS.length; i++) {
      const def = INITIAL_UNIT_SPAWNS[i];
      const poi = this._mapGrid.getPoi(def.poiId);
      if (!poi) {
        throw new Error(`Start-POI "${def.poiId}" für Einheit "${def.name}" nicht gefunden.`);
      }
      this.spawnUnit({
        id: def.id,
        name: def.name,
        faction: def.faction,
        type: def.type,
        shipClass: 'shipClass' in def ? def.shipClass : undefined,
        shipCount: 'shipCount' in def ? def.shipCount : undefined,
        landClass: 'landClass' in def ? def.landClass : undefined,
        col: poi.col,
        row: poi.row,
      });
    }
  }

  /**
   * Interne Pfadberechnung für Land-, See- und amphibische Bewegungen (Land + freie Fähre).
   * Bewahrt bei 0 freien Fähren die exakten Ablehnungsgründe ('impassable' / 'unreachable')
   * zuzüglich `needsTransport: true` für das UI.
   *
   * @param {import('./unitTypes.js').UnitEntity} unit
   * @param {number} targetCol
   * @param {number} targetRow
   */
  _findPathForUnit(unit, targetCol, targetRow) {
    const mapGrid = this._mapGrid;
    if (!mapGrid) {
      return { ok: false, reason: 'no_map' };
    }

    const startCol = unit.currentTile.col;
    const startRow = unit.currentTile.row;

    if (unit.domain !== 'land') {
      const seaRes = findPathAStar(mapGrid, startCol, startRow, targetCol, targetRow, unit.domain);
      if (!seaRes.ok) {
        return { ok: false, reason: seaRes.reason };
      }
      return { ok: true, path: seaRes.path, usesWater: true };
    }

    // Eingeschiffte Land-Einheit (hält bereits ihre Fähre) darf jederzeit amphibisch navigieren
    if (unit.isEmbarked) {
      const ampRes = findPathAStar(mapGrid, startCol, startRow, targetCol, targetRow, 'amphibious');
      if (!ampRes.ok) {
        return { ok: false, reason: ampRes.reason };
      }
      return { ok: true, path: ampRes.path, usesWater: true };
    }

    // 1) Normalen Landweg ohne Fähre bevorzugen
    const landRes = findPathAStar(mapGrid, startCol, startRow, targetCol, targetRow, 'land');
    if (landRes.ok) {
      return { ok: true, path: landRes.path, usesWater: false };
    }

    // 2) Prüfen, ob das Ziel überhaupt Land oder See ist (Gebirge/Steildünen bleiben strikt unpassierbar)
    const tCol = Math.round(targetCol);
    const tRow = Math.round(targetRow);
    const targetReachableTerrain =
      mapGrid.isPassable(tCol, tRow, 'land') || mapGrid.isPassable(tCol, tRow, 'sea');
    if (!targetReachableTerrain) {
      return { ok: false, reason: 'impassable' };
    }

    // 3) Fähren-Verfügbarkeit prüfen
    const requiredTransports = Math.max(1, unit.transportCost || 1);
    const pool = this.getTransportPool(unit.faction);
    if (pool.available < requiredTransports) {
      return {
        ok: false,
        reason: landRes.reason,
        needsTransport: true,
        requiredTransports,
        availableTransports: pool.available,
        totalTransports: pool.total,
      };
    }

    // 4) Amphibische A*-Route über Land + Meer planen
    const ampRes = findPathAStar(mapGrid, startCol, startRow, tCol, tRow, 'amphibious');
    if (!ampRes.ok) {
      return { ok: false, reason: ampRes.reason };
    }
    return { ok: true, path: ampRes.path, usesWater: true };
  }

  /**
   * Prüft, ob sich eine Einheit noch in aktiver Formierung (Integer-Ziel-Tick) befindet.
   * @param {import('./unitTypes.js').UnitEntity} unit
   * @returns {boolean}
   */
  _isUnitForming(unit) {
    const currentTick = this._gameState?.units?.baseTicksProcessed || 0;
    return (
      unit.state === 'forming' ||
      (typeof unit.formingUntilBaseTick === 'number' && unit.formingUntilBaseTick > currentTick)
    );
  }

  /**
   * Berechnet EINMALIG einen A*-Pfad, cacht ihn in unit.path und startet die Bewegung.
   * Bei Ablehnung ('impassable' | 'unreachable') bleibt die aktuelle Bewegung unverändert.
   *
   * @param {number} unitId
   * @param {number} targetCol
   * @param {number} targetRow
   */
  issueMoveOrder(unitId, targetCol, targetRow) {
    const unit = this._unitsById.get(unitId);
    if (!unit) {
      return { ok: false, reason: 'not_found' };
    }
    if (this._isUnitForming(unit)) {
      return { ok: false, reason: 'Einheit formiert sich noch' };
    }
    if (!this._mapGrid) {
      return { ok: false, reason: 'no_map' };
    }

    const result = this._findPathForUnit(unit, targetCol, targetRow);

    if (!result.ok) {
      return result;
    }

    if (result.path.length === 0) {
      this._cancelPendingEmbark(unit);
      unit.patrolZone = null;
      unit.interceptTargetId = null;
      unit.targetId = null;
      unit.conquestMode = null;
      unit.path.length = 0;
      unit.pathIndex = 0;
      unit.state = 'idle';
      return { ok: true, unitId: unit.id, pathLength: 0, etaDays: 0, usesWater: false };
    }

    this._cancelPendingEmbark(unit);
    unit.patrolZone = null;
    unit.interceptTargetId = null;
    unit.targetId = null;
    unit.conquestMode = null;
    unit.path = result.path;
    unit.pathIndex = 0;
    unit.state = 'moving';

    return {
      ok: true,
      unitId: unit.id,
      pathLength: result.path.length,
      etaDays: estimateEtaDays(unit),
      usesWater: Boolean(result.usesWater),
    };
  }

  /**
   * Manuelle Verfolgung & Angriff auf eine feindliche Einheit derselben Domain (ATTACK_UNIT):
   * Löscht eine ggf. aktive patrolZone, setzt state = 'intercepting' und plant sofort per A*
   * den Kurs auf das aktuelle Tile des Ziels.
   *
   * @param {number} unitId
   * @param {number} targetUnitId
   */
  issueAttackUnitOrder(unitId, targetUnitId) {
    const unit = this._unitsById.get(unitId);
    const target = this._unitsById.get(targetUnitId);
    if (!unit || !unit.alive || !this._mapGrid) {
      return { ok: false, reason: 'not_found' };
    }
    if (this._isUnitForming(unit)) {
      return { ok: false, reason: 'Einheit formiert sich noch' };
    }
    if (!target || !target.alive) {
      return { ok: false, reason: 'target_not_found' };
    }
    if (target.faction === unit.faction) {
      return { ok: false, reason: 'not_hostile' };
    }
    if (target.domain !== unit.domain) {
      return { ok: false, reason: 'domain_mismatch' };
    }

    const result = this._findPathForUnit(unit, target.currentTile.col, target.currentTile.row);

    if (!result.ok) {
      return result;
    }

    unit.patrolZone = null;
    unit.interceptTargetId = target.id;
    unit.targetId = null;
    unit.conquestMode = null;
    unit.path = result.path;
    unit.pathIndex = 0;
    unit.state = 'intercepting';
    unit.lastTargetCol = target.currentTile.col;
    unit.lastTargetRow = target.currentTile.row;
    unit.nextRepathAtTick = 0;

    return {
      ok: true,
      unitId: unit.id,
      targetUnitId: target.id,
      pathLength: result.path.length,
      etaDays: estimateEtaDays(unit),
      usesWater: Boolean(result.usesWater),
    };
  }

  /**
   * Angriff & Eroberung/Plünderung einer feindlichen Stadt oder eines Feldlagers (ATTACK_TARGET):
   * Plant per A* (inkl. amphibischer Überfahrt bei freien Fähren) den Marsch zum Ziel
   * und speichert targetId sowie conquestMode ('raze' | 'occupy') auf der Einheit.
   *
   * @param {number} unitId
   * @param {string} targetId
   * @param {import('./unitTypes.js').ConquestMode} mode
   */
  issueAttackTargetOrder(unitId, targetId, mode) {
    const unit = this._unitsById.get(unitId);
    if (!unit || !unit.alive) {
      return { ok: false, reason: 'not_found' };
    }
    if (this._isUnitForming(unit)) {
      return { ok: false, reason: 'Einheit formiert sich noch' };
    }
    if (!this._mapGrid) {
      return { ok: false, reason: 'no_map' };
    }
    if (unit.domain !== 'land') {
      return { ok: false, reason: 'invalid_domain' };
    }
    if (mode !== 'raze' && mode !== 'occupy') {
      return { ok: false, reason: 'invalid_mode' };
    }

    const target = typeof this._mapGrid.getCity === 'function' ? this._mapGrid.getCity(targetId) : null;
    if (!target) {
      return { ok: false, reason: 'target_not_found' };
    }
    if (target.razed) {
      return { ok: false, reason: 'target_razed' };
    }
    if (target.faction === unit.faction) {
      return { ok: false, reason: 'not_hostile' };
    }

    const result = this._findPathForUnit(unit, target.col, target.row);
    if (!result.ok) {
      return result;
    }

    this._cancelPendingEmbark(unit);
    unit.patrolZone = null;
    unit.interceptTargetId = null;
    unit.targetId = target.id;
    unit.conquestMode = mode;

    if (result.path.length === 0) {
      unit.path.length = 0;
      unit.pathIndex = 0;
      unit.state = 'idle';
      return {
        ok: true,
        unitId: unit.id,
        targetId: target.id,
        mode,
        pathLength: 0,
        etaDays: 0,
        usesWater: false,
      };
    }

    unit.path = result.path;
    unit.pathIndex = 0;
    unit.state = 'moving';

    return {
      ok: true,
      unitId: unit.id,
      targetId: target.id,
      mode,
      pathLength: result.path.length,
      etaDays: estimateEtaDays(unit),
      usesWater: Boolean(result.usesWater),
    };
  }

  /**
   * Plant einen A*-Abfangkurs für eine patrouillierende Einheit, ohne ihre bestehende
   * patrolZone zu löschen (wird von CampaignModule bei Feindkontakt in der Zone genutzt).
   *
   * @param {number} unitId
   * @param {number} targetCol
   * @param {number} targetRow
   * @param {number} targetUnitId
   */
  issueInterceptOrder(unitId, targetCol, targetRow, targetUnitId) {
    const unit = this._unitsById.get(unitId);
    if (!unit || !this._mapGrid) {
      return { ok: false, reason: 'not_found' };
    }

    const result = this._findPathForUnit(unit, targetCol, targetRow);

    if (!result.ok) {
      return result;
    }

    unit.interceptTargetId = targetUnitId;
    unit.path = result.path;
    unit.pathIndex = 0;
    unit.state = 'intercepting';
    unit.lastTargetCol = Math.round(targetCol);
    unit.lastTargetRow = Math.round(targetRow);
    return { ok: true, unitId: unit.id, pathLength: result.path.length };
  }

  /**
   * Führt eine Einheit nach beendetem Abfangmanöver sauber in ihre aktive Patrouillenzone zurück.
   * @param {number} unitId
   */
  resumePatrol(unitId) {
    const unit = this._unitsById.get(unitId);
    if (!unit || !this._mapGrid) return false;

    unit.interceptTargetId = null;
    const zone = unit.patrolZone;
    if (!zone || zone.waypoints.length === 0) {
      unit.path.length = 0;
      unit.pathIndex = 0;
      unit.state = 'idle';
      return false;
    }

    const wp = zone.waypoints[zone.waypointIndex % zone.waypoints.length];
    const res = findPathAStar(
      this._mapGrid,
      unit.currentTile.col,
      unit.currentTile.row,
      wp.col,
      wp.row,
      unit.domain
    );

    unit.state = 'patrolling';
    if (res.ok) {
      unit.path = res.path;
      unit.pathIndex = 0;
    } else {
      unit.path.length = 0;
      unit.pathIndex = 0;
    }
    return true;
  }

  /**
   * Weist einer See-Einheit eine dynamische BFS-Patrouillenzone zu und plant sofort
   * per A* den Weg zum ersten Patrouillen-Wegpunkt.
   *
   * @param {number} unitId
   * @param {number} centerCol
   * @param {number} centerRow
   * @returns {{ ok: true, unitId: number, tileBudget: number, tileCount: number, waypointCount: number } | { ok: false, reason: 'not_found' | 'no_map' | 'invalid_domain' | 'impassable' | 'unreachable' }}
   */
  issuePatrolZoneOrder(unitId, centerCol, centerRow) {
    const unit = this._unitsById.get(unitId);
    if (!unit) {
      return { ok: false, reason: 'not_found' };
    }
    if (!this._mapGrid) {
      return { ok: false, reason: 'no_map' };
    }
    if (unit.domain !== 'sea') {
      return { ok: false, reason: 'invalid_domain' };
    }

    const patrolAreaMult = getResearchBonuses(this._gameState, unit.faction).patrolAreaMult;
    const tileBudget = computePatrolTileBudget(
      unit.shipClass || 'trireme',
      unit.shipCount || 1,
      patrolAreaMult
    );
    const zoneRes = computePatrolZone(this._mapGrid, centerCol, centerRow, tileBudget);
    if (!zoneRes.ok) {
      return { ok: false, reason: zoneRes.reason };
    }

    const zone = zoneRes.zone;
    const waypoints = zone.waypoints;
    if (waypoints.length === 0) {
      return { ok: false, reason: 'impassable' };
    }

    let firstWpIndex = 0;
    if (
      waypoints.length > 1 &&
      unit.currentTile.col === waypoints[0].col &&
      unit.currentTile.row === waypoints[0].row
    ) {
      firstWpIndex = 1;
    }

    const targetWp = waypoints[firstWpIndex];
    const pathRes = findPathAStar(
      this._mapGrid,
      unit.currentTile.col,
      unit.currentTile.row,
      targetWp.col,
      targetWp.row,
      'sea'
    );
    if (!pathRes.ok) {
      return { ok: false, reason: pathRes.reason };
    }

    zone.waypointIndex = firstWpIndex;
    unit.patrolZone = zone;
    unit.interceptTargetId = null;
    unit.path = pathRes.path;
    unit.pathIndex = 0;
    unit.state = 'patrolling';

    return {
      ok: true,
      unitId: unit.id,
      tileBudget: zone.tileBudget,
      tileCount: zone.tiles.length,
      waypointCount: waypoints.length,
    };
  }

  /**
   * Bricht den laufenden Befehl (inkl. aktiver Patrouillenzone) sauber ab.
   * @param {number} unitId
   * @returns {boolean}
   */
  cancelOrder(unitId) {
    const unit = this._unitsById.get(unitId);
    if (!unit) return false;
    unit.path.length = 0;
    unit.pathIndex = 0;
    unit.state = 'idle';
    unit.patrolZone = null;
    unit.patrolRoute = null;
    unit.interceptTargetId = null;
    unit.targetId = null;
    unit.conquestMode = null;
    unit.lastTargetCol = -1;
    unit.lastTargetRow = -1;

    // Falls Einschiffungs-Countdown lief: abbrechen und vorreservierte Fähre freigeben
    this._cancelPendingEmbark(unit);

    // Falls Einheit noch auf einem Land-Tile steht, aber bereits eingeschifft war: Fähre freigeben
    if (
      unit.domain === 'land' &&
      unit.isEmbarked &&
      this._mapGrid &&
      this._mapGrid.isPassable(unit.currentTile.col, unit.currentTile.row, 'land')
    ) {
      this._disembarkUnit(unit);
    }
    return true;
  }

  /**
   * Bricht eine laufende Verlade-/Einschiffungsphase am Ufer ab und gibt vorreservierte Fähren frei.
   * @param {import('./unitTypes.js').UnitEntity} unit
   */
  _cancelPendingEmbark(unit) {
    if (unit.embarkReadyAtTick <= 0) return;
    unit.embarkReadyAtTick = 0;
    unit.embarkingAtPort = false;
    if (!unit.isEmbarked && unit.embarkedTransports > 0) {
      const qty = unit.embarkedTransports;
      unit.embarkedTransports = 0;
      this._releaseTransports(unit.faction, qty, { destroyTransports: false });
    }
  }

  /**
   * Schiffet eine Land-Einheit auf Land-Terrain wieder aus und gibt gebundene Fähren frei.
   * @param {import('./unitTypes.js').UnitEntity} unit
   */
  _disembarkUnit(unit) {
    if (!unit.isEmbarked) return;
    const qty = unit.embarkedTransports || 0;
    unit.isEmbarked = false;
    unit.embarkedTransports = 0;
    if (qty > 0) {
      this._releaseTransports(unit.faction, qty, { destroyTransports: false });
    }
    if (this._eventBus) {
      this._eventBus.emit('units:embarkChanged', {
        unitId: unit.id,
        faction: unit.faction,
        isEmbarked: false,
        embarkedTransports: 0,
      });
    }
  }

  /**
   * Passt Schiffsklasse und/oder Schiffsanzahl einer See-Einheit an (z. B. für Inspector-Tests)
   * und aktualisiert speedTilesPerDay sowie ggf. eine bereits aktive Patrouillenzone.
   *
   * @param {number} unitId
   * @param {{ shipClass?: import('./unitTypes.js').ShipClassKey, shipCount?: number }} config
   */
  setFleetConfig(unitId, { shipClass, shipCount } = {}) {
    const unit = this._unitsById.get(unitId);
    if (!unit || unit.domain !== 'sea') {
      return { ok: false, reason: 'invalid_unit' };
    }

    if (shipClass) {
      const spec = SHIP_CLASSES[shipClass];
      if (!spec || spec.isPoolOnly) {
        return { ok: false, reason: 'invalid_ship_class' };
      }
      applyShipClassStats(unit, spec.key, {
        isNew: false,
        gameState: this._gameState,
      });
    }

    if (typeof shipCount === 'number' && Number.isFinite(shipCount)) {
      unit.shipCount = Math.max(1, Math.min(20, Math.floor(shipCount)));
    }

    // Falls bereits eine Patrouillenzone aktiv ist: mit neuem Budget sofort neu berechnen
    if (unit.state === 'patrolling' && unit.patrolZone) {
      const center = unit.patrolZone.center;
      this.issuePatrolZoneOrder(unit.id, center.col, center.row);
    }

    const patrolAreaMult = getResearchBonuses(this._gameState, unit.faction).patrolAreaMult;
    return {
      ok: true,
      unitId: unit.id,
      shipClass: unit.shipClass,
      shipCount: unit.shipCount,
      tileBudget: computePatrolTileBudget(
        unit.shipClass || 'trireme',
        unit.shipCount || 1,
        patrolAreaMult
      ),
    };
  }

  /**
   * @param {number} unitId
   * @returns {import('./unitTypes.js').UnitEntity | null}
   */
  getUnitById(unitId) {
    return this._unitsById.get(unitId) || null;
  }

  /**
   * Liefert alle Einheiten in stabiler, deterministischer ID-Reihenfolge.
   * @returns {Array<import('./unitTypes.js').UnitEntity>}
   */
  getAllUnits() {
    return this._units;
  }

  /**
   * @param {import('./unitTypes.js').UnitEntity | number} unitOrId
   * @returns {number}
   */
  estimateEtaDays(unitOrId) {
    const unit = typeof unitOrId === 'number' ? this.getUnitById(unitOrId) : unitOrId;
    return estimateEtaDays(unit, this._gameState);
  }

  /**
   * Deterministischer Basis-Tick (0.1s fix; 10 Basis-Ticks = 1 Spieltag).
   * STRIKT ZERO-GC: klassische for-Schleife, keine Array-/Objekt-Allokationen.
   */
  _onBaseTick() {
    this._gameState.units.baseTicksProcessed += 1;
    const currentTick = this._gameState.units.baseTicksProcessed;

    const units = this._units;
    const count = units.length;
    const ticksPerDay = TIME_CONFIG.BASE_TICKS_PER_DAY;
    const mapGrid = this._mapGrid;
    const transportSpeed = SHIP_CLASSES.transport.speedTilesPerDay;

    for (let i = 0; i < count; i++) {
      const unit = units[i];

      // 1) Vor dem Schritt: prevPos sichern & movedTile-Dirty-Flag zurücksetzen
      unit.prevPos.x = unit.currPos.x;
      unit.prevPos.y = unit.currPos.y;
      unit.movedTile = false;

      // Im aktiven Gefecht, bei Formierung oder bei besiegten Einheiten pausiert die Bewegung sauber
      if (!unit.alive || unit.combatState === 'fighting') continue;
      if (unit.state === 'forming' || (unit.formingUntilBaseTick || 0) > currentTick) continue;

      // 2) Bewegung nur im Zustand 'moving', 'patrolling' oder 'intercepting'
      const isMoving = unit.state === 'moving';
      const isPatrolling = unit.state === 'patrolling';
      const isIntercepting = unit.state === 'intercepting';
      if (!isMoving && !isPatrolling && !isIntercepting) continue;

      const path = unit.path;
      const pathLen = path.length;
      if (pathLen === 0 || unit.pathIndex >= pathLen) {
        if (isPatrolling) {
          this._advancePatrolLeg(unit);
        } else if (isMoving) {
          unit.path.length = 0;
          unit.pathIndex = 0;
          unit.state = 'idle';
        }
        continue;
      }

      const isLandUnit = unit.domain === 'land';

      // Laufende Einschiffungs-Verladung am Ufer (Hafen = 2 Ticks, Nicht-Hafen = 12 Ticks)
      if (isLandUnit && !unit.isEmbarked && unit.embarkReadyAtTick > 0) {
        if (currentTick < unit.embarkReadyAtTick) {
          continue;
        }
        unit.embarkReadyAtTick = 0;
        unit.embarkingAtPort = false;
        unit.isEmbarked = true;
        if (this._eventBus) {
          this._eventBus.emit('units:embarkChanged', {
            unitId: unit.id,
            faction: unit.faction,
            isEmbarked: true,
            embarkedTransports: unit.embarkedTransports,
          });
        }
      }

      const heroSpeedMult = unit.isEmbarked ? 1 : getUnitHeroBonuses(this._gameState, unit).speedMult;
      const researchSpeedMult =
        !unit.isEmbarked && unit.domain === 'land'
          ? getResearchBonuses(this._gameState, unit.faction).landSpeedMult
          : 1;
      let speedPerDay = unit.isEmbarked
        ? transportSpeed
        : unit.speedTilesPerDay * heroSpeedMult * researchSpeedMult;
      let remaining = speedPerDay / ticksPerDay;
      let abortedByShortage = false;
      let waitingForEmbark = false;

      while (remaining > 1e-9 && unit.pathIndex < pathLen) {
        const wp = path[unit.pathIndex];

        // Amphibische Einschiffung starten, sobald eine Land-Einheit einen Wasser-Wegpunkt ansteuert
        if (isLandUnit && mapGrid && !unit.isEmbarked) {
          if (mapGrid.isPassable(wp.col, wp.row, 'sea')) {
            const needed = unit.transportCost > 0 ? unit.transportCost : 1;
            if (!this._reserveTransports(unit.faction, needed)) {
              // Keine freie Fähre mehr (z. B. durch andere Legion belegt) -> sauber am Ufer stoppen
              unit.path.length = 0;
              unit.pathIndex = 0;
              unit.state = 'idle';
              unit.interceptTargetId = null;
              unit.targetId = null;
              unit.conquestMode = null;
              abortedByShortage = true;
              if (this._eventBus) {
                this._eventBus.emit('units:transportShortage', {
                  unitId: unit.id,
                  unitName: unit.name,
                  faction: unit.faction,
                  required: needed,
                });
              }
              break;
            }
            const atPort =
              (typeof mapGrid.isPortTile === 'function' && mapGrid.isPortTile(wp.col, wp.row)) ||
              (typeof mapGrid.isNearPort === 'function' &&
                mapGrid.isNearPort(unit.currentTile.col, unit.currentTile.row));
            const delayTicks = atPort ? EMBARK_TICKS_PORT : EMBARK_TICKS_BEACH;
            unit.embarkedTransports = needed;
            unit.embarkingAtPort = atPort;
            unit.embarkReadyAtTick = currentTick + delayTicks;
            waitingForEmbark = true;
            break;
          }
        }

        const dx = wp.col - unit.currPos.x;
        const dy = wp.row - unit.currPos.y;
        const dist = Math.hypot(dx, dy);

        if (dist <= remaining + 1e-9) {
          // Wegpunkt erreicht -> verbleibende Rest-Distanz sauber für das nächste Segment nutzen
          unit.currPos.x = wp.col;
          unit.currPos.y = wp.row;
          remaining -= dist;
          unit.pathIndex += 1;
        } else {
          const ratio = remaining / dist;
          unit.currPos.x += dx * ratio;
          unit.currPos.y += dy * ratio;
          remaining = 0;
        }
      }

      if (abortedByShortage || waitingForEmbark) {
        continue;
      }

      // 3) Letzter Wegpunkt erreicht -> exakt auf Ziel snappen
      const reachedEnd = unit.pathIndex >= pathLen;
      if (reachedEnd) {
        const lastWp = path[pathLen - 1];
        unit.currPos.x = lastWp.col;
        unit.currPos.y = lastWp.row;
      }

      // 4) Integer-Tile-Wechsel prüfen & movedTile-Dirty-Flag setzen (Vorbereitung für Schritt 4 Kriegsnebel)
      const newCol = Math.round(unit.currPos.x);
      const newRow = Math.round(unit.currPos.y);
      if (newCol !== unit.currentTile.col || newRow !== unit.currentTile.row) {
        unit.currentTile.col = newCol;
        unit.currentTile.row = newRow;
        unit.movedTile = true;
      }

      // 4b) Ausschiffen auf Land: sobald die Einheit auf einem Land-Tile angekommen ist und nicht mehr ins Wasser steuert
      if (isLandUnit && unit.isEmbarked && mapGrid) {
        if (mapGrid.isPassable(unit.currentTile.col, unit.currentTile.row, 'land')) {
          const nextIsSea =
            !reachedEnd &&
            unit.pathIndex < pathLen &&
            mapGrid.isPassable(path[unit.pathIndex].col, path[unit.pathIndex].row, 'sea');
          if (!nextIsSea) {
            this._disembarkUnit(unit);
          }
        }
      }

      // 5) Abschluss: 'moving' -> 'idle', 'patrolling' -> nächste Etappe, 'intercepting' -> Pfad leeren (CampaignModule übernimmt)
      if (reachedEnd) {
        if (isPatrolling) {
          this._advancePatrolLeg(unit);
        } else if (isIntercepting) {
          unit.path.length = 0;
          unit.pathIndex = 0;
        } else {
          unit.path.length = 0;
          unit.pathIndex = 0;
          unit.state = 'idle';
        }
      }
    }
  }

  /**
   * Schaltet eine patrouillierende Flottille deterministisch auf den nächsten Wegpunkt
   * ihrer Patrouillenzone weiter und berechnet einmalig per A* den neuen Pfad.
   * @param {import('./unitTypes.js').UnitEntity} unit
   */
  _advancePatrolLeg(unit) {
    const zone = unit.patrolZone;
    if (!this._mapGrid || !zone || zone.waypoints.length === 0) {
      unit.path.length = 0;
      unit.pathIndex = 0;
      unit.state = 'idle';
      return;
    }

    const wpCount = zone.waypoints.length;
    const nextIdx = (zone.waypointIndex + 1) % wpCount;
    zone.waypointIndex = nextIdx;
    const nextWp = zone.waypoints[nextIdx];

    const res = findPathAStar(
      this._mapGrid,
      unit.currentTile.col,
      unit.currentTile.row,
      nextWp.col,
      nextWp.row,
      unit.domain
    );

    if (!res.ok || res.path.length === 0) {
      unit.path.length = 0;
      unit.pathIndex = 0;
      if (wpCount <= 1) {
        unit.state = 'idle';
      }
      return;
    }

    unit.path = res.path;
    unit.pathIndex = 0;
  }

  _onDayTick() {
    this._gameState.units.dayTicksProcessed += 1;
  }

  _onPoliticalTick() {
    this._gameState.units.politicalTicksProcessed += 1;
  }

  /**
   * Kontinuierlicher Simulationsschritt (wird von der Engine NUR bei gameDeltaTime > 0 aufgerufen).
   * @param {number} gameDeltaTime
   */
  updateSimulation(gameDeltaTime) {
    if (gameDeltaTime <= 0) return;
    this._gameState.units.lastSimDelta = gameDeltaTime;
    this._gameState.units.accumulatedSimTime += gameDeltaTime;
  }
}

/**
 * Exportierte Hilfsfunktionen auf Modul-Ebene (delegieren an die aktive UnitsModule-Instanz).
 */

/**
 * @param {number} unitId
 * @param {number} targetCol
 * @param {number} targetRow
 */
export function issueMoveOrder(unitId, targetCol, targetRow) {
  if (!activeUnitsModule) {
    return { ok: false, reason: /** @type {const} */ ('no_map') };
  }
  return activeUnitsModule.issueMoveOrder(unitId, targetCol, targetRow);
}

/** @param {number} unitId */
export function cancelOrder(unitId) {
  if (!activeUnitsModule) return false;
  return activeUnitsModule.cancelOrder(unitId);
}

/** @param {number} unitId */
export function getUnitById(unitId) {
  if (!activeUnitsModule) return null;
  return activeUnitsModule.getUnitById(unitId);
}

export function getAllUnits() {
  if (!activeUnitsModule) return [];
  return activeUnitsModule.getAllUnits();
}
