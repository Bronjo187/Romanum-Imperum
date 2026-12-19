// @ts-check

import { isTileInPatrolZone } from '../units/patrolZone.js';
import { LAND_CLASSES, SHIP_CLASSES, applyMergedLandStats, getLandStatsForWeight } from '../units/unitTypes.js';
import {
  CURIA_CONFIG,
  applyBattleVictoryPeopleImpulse,
  computeCuriaSeats,
  computeMilitaryGrainUpkeep,
  computeMilitaryUpkeep,
  computePeopleDailyDrift,
  ensureCuriaPolitics,
  isSenateSupplyBlockaded,
  round2,
  syncSenateFromCuria,
} from './politicsModule.js';
import {
  canHeroAbsorbMergeWeight,
  checkHeroUnlockMilestones,
  getUnitHeroBonuses,
  syncHeroAfterMerge,
} from './heroesModule.js';
import {
  enqueueBuildingConstruction,
  getCityRecruitTicks,
  getRomeBuildingGoldIncome,
  getRomeGrainEconomy,
  getRomeMaxGrain,
  processConstructionQueue,
} from './buildingsModule.js';
import { getResearchBonuses, getResearchBonusesFromFaction } from './researchModule.js';

/**
 * Konvertiert eine positive Ganzzahl deterministisch in römische Ziffern.
 * @param {number} num
 * @returns {string}
 */
function toRomanNumeral(num) {
  let n = Math.max(1, Math.floor(num));
  const vals = [1000, 900, 500, 400, 100, 90, 50, 40, 10, 9, 5, 4, 1];
  const syms = ['M', 'CM', 'D', 'CD', 'C', 'XC', 'L', 'XL', 'X', 'IX', 'V', 'IV', 'I'];
  let out = '';
  for (let i = 0; i < vals.length; i++) {
    while (n >= vals[i]) {
      out += syms[i];
      n -= vals[i];
    }
  }
  return out;
}

/**
 * Zentrale Konfiguration des Vertical-Slice-Spielkreislaufs (Schritt 5A).
 * Alle Cooldowns und Intervalle sind strikt Integer-Basis-Ticks (0.1s Spielzeit; 10 = 1 Tag).
 */
export const CAMPAIGN_CONFIG = Object.freeze({
  // Fraktions-Grenzen
  GRAIN_MIN: 0,
  GRAIN_MAX: 200,
  POLITICAL_MIN: 0,
  POLITICAL_MAX: 100,

  // Tages-Tick-Verbrauch, Eigenproduktion & Heilung
  DAILY_GRAIN_PRODUCTION: 4,
  DAILY_GRAIN_CONSUMPTION: 2,
  STARVATION_PEOPLE_PENALTY: 2,
  DAILY_ROME_HEAL_HP: 5,

  // Getreide-Karawane (Syrakus -> Ostia)
  CARAVAN_DELIVER_GRAIN: 35,
  CARAVAN_DELIVER_PEOPLE: 3,
  CARAVAN_LOST_PEOPLE_PENALTY: 10,
  CARAVAN_RESPAWN_TICKS: 120,
  CARAVAN_LOST_RESPAWN_TICKS: 150,
  CARAVAN_ARRIVAL_DIST_SQ: 1.5 * 1.5,

  // Piraten-Korsaren (Piratenbucht)
  PIRATE_REPATH_TICKS: 20,
  PIRATE_DEFEAT_PEOPLE: 4,
  PIRATE_DEFEAT_SENATE: 3,
  PIRATE_RESPAWN_TICKS: 250,

  // Barbaren-Kriegstrupp (Norditalien / Alpen-Pässe)
  BARBARIAN_ADVANCE_START_TICK: 150, // Tag 15
  BARBARIAN_REPATH_TICKS: 30,
  BARBARIAN_DEFEAT_SENATE: 10,
  BARBARIAN_RESPAWN_TICKS: 350,

  // Römische Einheiten-Verluste & konfigurierbare Respawn-Zeit (vorerst 0 Ticks zum Testen)
  ROMAN_FLEET_RESPAWN_TICKS: 0,
  ROMAN_LEGION_RESPAWN_TICKS: 0,
  ROMAN_UNIT_LOST_SENATE_PENALTY: 8,
  ROMAN_UNIT_LOST_PEOPLE_PENALTY: 6,

  // Karthago-Patrouillen & Belohnungen
  CARTHAGE_REPATH_TICKS: 35,
  CARTHAGE_DEFEAT_TREASURY: 45,

  // Flottillen-Abfang, manuelle Verfolgung & Kampf
  INTERCEPT_REPATH_TICKS: 15,
  PURSUIT_REPATH_TICKS: 10,
  INTERCEPT_PURSUIT_BUFFER: 3,
  COMBAT_RANGE: 1.6,
  COMBAT_RANGE_SQ: 1.6 * 1.6,
  COMBAT_INTERVAL_TICKS: 5,

  // Städte- & Lager-Belagerung, Plünderung ('raze') & Besetzung ('occupy')
  CAMP_RESPAWN_TICKS: 400,
  CAMP_RESPAWN_BLOCKED_RETRY_TICKS: 50,
  OCCUPY_INITIAL_LOYALTY: 40,
  OCCUPY_GARRISON_RATIO: 0.35,
  OCCUPY_ORDER_RADIUS: 4,
  OCCUPY_ORDER_RADIUS_SQ: 4 * 4,
  OCCUPY_PACIFIED_LOYALTY: 60,
  OCCUPY_LOYALTY_GAIN_GUARDED: 3,
  OCCUPY_LOYALTY_GAIN_PACIFIED: 1,
  OCCUPY_LOYALTY_LOSS_UNGUARDED: 4,
  OCCUPY_LOYALTY_LOSS_STARVATION: 6,
  OCCUPY_LOYALTY_LOSS_THREATENED: 5,
  OCCUPY_REVOLT_THRESHOLD: 20,
  OCCUPY_REVOLT_GRACE_DAYS: 2,
  OCCUPY_DAILY_GARRISON_REPAIR: 4,
  RECAPTURE_GARRISON_RATIO: 0.6,
  REVOLT_GARRISON_RATIO: 0.65,
  PLUNDER_TREASURY_LOSS: 35,
});

export const ROMAN_FLEET_RESPAWN_TICKS = CAMPAIGN_CONFIG.ROMAN_FLEET_RESPAWN_TICKS;
export const ROMAN_LEGION_RESPAWN_TICKS = CAMPAIGN_CONFIG.ROMAN_LEGION_RESPAWN_TICKS;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

/**
 * Prüft Feindseligkeit zwischen zwei Fraktionen.
 * @param {string} fa
 * @param {string} fb
 */
function areHostile(fa, fb) {
  if (fa === fb) return false;
  return (
    (fa === 'rome' && (fb === 'pirates' || fb === 'barbarians' || fb === 'carthage')) ||
    (fb === 'rome' && (fa === 'pirates' || fa === 'barbarians' || fa === 'carthage'))
  );
}

/**
 * Berechnet den effektiven Basis-Angriff (Flottillen skalieren dezent mit shipCount;
 * römische Einheiten berücksichtigen Senatsblockade vs. Klientel-Armee & Kasse).
 * @param {import('../units/unitTypes.js').UnitEntity} unit
 * @param {any} [faction]
 */
export function getEffectiveAttack(unit, faction = null) {
  if (unit.attack <= 0) return 0;
  let atk = unit.attack;
  if (unit.type === 'fleet') {
    const count = unit.shipCount > 1 ? unit.shipCount : 1;
    atk = unit.attack * (1 + 0.25 * (count - 1));
  }

  if (unit.faction === 'rome' && faction) {
    const politics = ensureCuriaPolitics(faction);
    if (unit.allegiance === 'personal') {
      if (politics && politics.treasury <= 0) {
        atk *= CURIA_CONFIG.TREASURY_EMPTY_ATTACK_MULT;
      }
    } else if (isSenateSupplyBlockaded(faction)) {
      atk *= CURIA_CONFIG.SENATE_BLOCKADE_ATTACK_MULT;
    }

    const researchBonuses = getResearchBonusesFromFaction(faction);
    if (unit.domain === 'land') {
      atk *= researchBonuses.landAttackMult;
    } else if (
      unit.domain === 'sea' &&
      (unit.shipClass === 'trireme' || unit.shipClass === 'quinquereme')
    ) {
      atk *= researchBonuses.heavyShipAttackMult;
    }
  }

  // Defensive Gefechtsfähigkeit während laufender Formierung: -15 % Angriffsmalus
  if (unit.state === 'forming') {
    atk *= 0.85;
  }

  return atk;
}

const MERGE_MAX_DIST = 2.5;
const MERGE_MAX_DIST_SQ = MERGE_MAX_DIST * MERGE_MAX_DIST;
const MERGE_LEGIO_CLIENT_COST = 40;
const MERGE_LEGIO_OPTIMATES_PENALTY = 6;
const MERGE_FORMATION_TICKS_COHORS = 20;
const MERGE_FORMATION_TICKS_LEGIO = 30;

/**
 * Reine Hilfsfunktion für UI & Befehlsvalidierung: prüft einen geplanten Land-Truppen-Merge
 * und berechnet alle Zielwerte ohne Seiteneffekte.
 *
 * @param {any} state
 * @param {number} targetUnitId
 * @param {number[]} sourceUnitIds
 */
export function getMergePreview(state, targetUnitId, sourceUnitIds) {
  const invalid = (reason, extra = {}) => ({
    valid: false,
    reason,
    totalWeight: 0,
    resultingClass: null,
    combinedHp: 0,
    newMaxHp: 0,
    newAttack: 0,
    newUpkeepGold: 0,
    newUpkeepGrain: 0,
    formationDays: 0,
    requiresPersonalClient: false,
    clientCost: 0,
    ...extra,
  });

  if (!state || typeof targetUnitId !== 'number' || !Number.isFinite(targetUnitId)) {
    return invalid('Ungültige Ziel-Einheit');
  }
  if (!Array.isArray(sourceUnitIds) || sourceUnitIds.length === 0) {
    return invalid('Mindestens eine Quell-Einheit erforderlich');
  }

  const allUnits = Array.isArray(state?.units?.entities)
    ? state.units.entities
    : Array.isArray(state?.units)
      ? state.units
      : [];

  /** @type {Map<number, any>} */
  const byId = new Map();
  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i];
    if (u && typeof u.id === 'number') {
      byId.set(u.id, u);
    }
  }

  const seenIds = new Set([targetUnitId]);
  const targetUnit = byId.get(targetUnitId);
  if (!targetUnit || !targetUnit.alive || targetUnit.faction !== 'rome' || targetUnit.domain !== 'land') {
    return invalid('Ungültige römische Land-Einheit');
  }

  const participants = [targetUnit];
  for (let i = 0; i < sourceUnitIds.length; i++) {
    const srcId = sourceUnitIds[i];
    if (typeof srcId !== 'number' || !Number.isFinite(srcId)) {
      return invalid('Ungültige Quell-Einheit');
    }
    if (seenIds.has(srcId)) {
      return invalid('Doppelte Einheiten-ID beim Verschmelzen');
    }
    seenIds.add(srcId);

    const srcUnit = byId.get(srcId);
    if (!srcUnit || !srcUnit.alive || srcUnit.faction !== 'rome' || srcUnit.domain !== 'land') {
      return invalid('Ungültige römische Land-Einheit');
    }
    participants.push(srcUnit);
  }

  const currentBaseTick =
    typeof state?.units?.baseTicksProcessed === 'number'
      ? state.units.baseTicksProcessed
      : typeof state?.time?.base === 'number'
        ? state.time.base
        : 0;

  for (let i = 0; i < participants.length; i++) {
    const u = participants[i];
    if (u.combatState === 'fighting') {
      return invalid('Einheit befindet sich im Gefecht');
    }
    if (u.state === 'forming' || (typeof u.formingUntilBaseTick === 'number' && u.formingUntilBaseTick > currentBaseTick)) {
      return invalid('Einheit formiert sich noch');
    }
  }

  const tx = typeof targetUnit.currPos?.x === 'number' ? targetUnit.currPos.x : targetUnit.currentTile?.col ?? 0;
  const ty = typeof targetUnit.currPos?.y === 'number' ? targetUnit.currPos.y : targetUnit.currentTile?.row ?? 0;
  for (let i = 1; i < participants.length; i++) {
    const src = participants[i];
    const sx = typeof src.currPos?.x === 'number' ? src.currPos.x : src.currentTile?.col ?? 0;
    const sy = typeof src.currPos?.y === 'number' ? src.currPos.y : src.currentTile?.row ?? 0;
    const dx = sx - tx;
    const dy = sy - ty;
    if (dx * dx + dy * dy > MERGE_MAX_DIST_SQ) {
      return invalid('Truppen zu weit voneinander entfernt');
    }
  }

  let totalWeight = 0;
  let sumHp = 0;
  let hasPersonal = false;
  /** @type {string | null} */
  let preservedHeroId = null;

  for (let i = 0; i < participants.length; i++) {
    const u = participants[i];
    const w = typeof u.cohortWeight === 'number' && u.cohortWeight > 0 ? u.cohortWeight : 1;
    totalWeight += w;
    sumHp += typeof u.hp === 'number' && Number.isFinite(u.hp) ? Math.max(0, u.hp) : 0;
    if (u.allegiance === 'personal') {
      hasPersonal = true;
    }
    const hId = u.heroId ?? null;
    if (hId !== null && hId !== '') {
      if (preservedHeroId !== null && preservedHeroId !== hId) {
        return invalid('Zwei verschiedene Kriegshelden können nicht verschmolzen werden', { totalWeight });
      }
      preservedHeroId = hId;
    }
  }

  if (totalWeight > 4) {
    return invalid('Maximale Legionsgröße (4/4) überschritten', { totalWeight });
  }
  if (totalWeight < 2) {
    return invalid('Ungültiges Truppengewicht', { totalWeight });
  }

  if (preservedHeroId !== null) {
    const heroCheck = canHeroAbsorbMergeWeight(state, preservedHeroId, participants, 'rome');
    if (!heroCheck.ok) {
      return invalid(heroCheck.reason || 'Kommando-Limit überschritten', { totalWeight });
    }
  }

  const stats = getLandStatsForWeight(totalWeight);
  if (!stats) {
    return invalid('Ungültiges Truppengewicht', { totalWeight });
  }

  const combinedHp = Math.min(stats.maxHp, sumHp);
  const formationTicks = totalWeight === 4 ? MERGE_FORMATION_TICKS_LEGIO : MERGE_FORMATION_TICKS_COHORS;
  const formationDays = formationTicks / 10;

  const rome = state?.factions?.rome || null;
  const politics = rome ? ensureCuriaPolitics(rome) : null;
  const curia = politics ? computeCuriaSeats(politics) : null;
  const requiresPersonalClient = Boolean(
    !hasPersonal &&
      totalWeight === 4 &&
      politics &&
      politics.senateMode === 'republic' &&
      curia &&
      curia.loyalSeats < 16
  );
  const clientCost = requiresPersonalClient ? MERGE_LEGIO_CLIENT_COST : 0;

  return {
    valid: true,
    reason: null,
    totalWeight,
    resultingClass: stats.landClass,
    combinedHp,
    newMaxHp: stats.maxHp,
    newAttack: stats.attack,
    newUpkeepGold: stats.upkeepPerDay,
    newUpkeepGrain: stats.upkeepGrainPerDay,
    formationDays,
    requiresPersonalClient,
    clientCost,
  };
}

/**
 * Prüft O(1) per kleinem Integer-Quadrat, ob (col, row) innerhalb der Patrouillenzone
 * oder des Verfolgungspuffers (buffer Tiles) liegt.
 * @param {import('../units/unitTypes.js').UnitEntity} fleet
 * @param {number} col
 * @param {number} row
 * @param {number} buffer
 */
function isNearPatrolZone(fleet, col, row, buffer) {
  if (!fleet.patrolZone || !fleet.patrolZone.tileKeys) return false;
  const keys = fleet.patrolZone.tileKeys;
  if (keys.has(`${col},${row}`)) return true;

  for (let dr = -buffer; dr <= buffer; dr++) {
    for (let dc = -buffer; dc <= buffer; dc++) {
      if (dc * dc + dr * dr <= buffer * buffer) {
        if (keys.has(`${col + dc},${row + dr}`)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Vertical-Slice-Spielkreislauf (Schritt 5A: reine 2D-Logik, 100% deterministisch):
 * - Getreide-Karawane (Syrakus -> Ostia) + Grundverbrauch & Hunger-Strafe
 * - Piraten-Korsaren (jagen Karawanen) + Flottillen-Abfang aus Patrouillenzone
 * - Barbaren-Kriegstrupp (Nordgrenze, rückt ab Tag 15 vor) + Landkampf
 * - Simultane Kampfticks alle 5 Basis-Ticks per Mulberry32-PRNG
 * - Alle Cooldowns & Respawns strikt als Integer-Ziel-Ticks (readyAtBaseTick)
 */
export class CampaignModule {
  /**
   * @param {object} params
   * @param {import('../state/gameState.js').GameState} params.gameState
   * @param {import('../map/mapGrid.js').MapGrid} params.mapGrid
   * @param {import('../units/unitsModule.js').UnitsModule} params.unitsModule
   * @param {import('../core/eventBus.js').EventBus} params.eventBus
   * @param {import('../core/prng.js').SeededPRNG} params.prng
   * @param {boolean} [params.spawnCaravan=true]
   * @param {boolean} [params.spawnPirate=true]
   * @param {boolean} [params.spawnBarbarian=true]
   * @param {boolean} [params.spawnCarthage=true]
   */
  constructor({
    gameState,
    mapGrid,
    unitsModule,
    eventBus,
    prng,
    spawnCaravan = true,
    spawnPirate = true,
    spawnBarbarian = true,
    spawnCarthage = true,
  }) {
    this._gameState = gameState;
    this._mapGrid = mapGrid;
    if (this._gameState?.map && !this._gameState.map.cities && this._mapGrid?.cities) {
      this._gameState.map.cities = this._mapGrid.cities;
    }
    this._unitsModule = unitsModule;
    this._eventBus = eventBus;
    this._prng = prng;
    /** @type {import('../fog/fogOfWar.js').FogOfWarModule | null} */
    this._fogOfWar = null;

    this._currentBaseTick = 0;
    this._nextShipyardOrderId = 1;
    this._nextShipyardFleetNum = 2;
    this._nextBarracksOrderId = 1;
    this._nextLandUnitNum = {
      centuria: 1,
      cohors: 1,
      legio: 2,
    };

    // Integer-Ziel-Ticks für Respawns (-1 = kein Respawn geplant)
    this.respawns = {
      caravanReadyAtTick: -1,
      pirateReadyAtTick: -1,
      barbarianReadyAtTick: -1,
      /** @type {Array<{ readyAtTick: number, spec: { id: number, name: string, faction: string, allegiance: 'senate' | 'personal', type: 'legion' | 'fleet', shipClass: any, shipCount: number } }>} */
      romanQueue: [],
    };

    // Aktive Akteurs-IDs (O(1) Zugriff ohne Array-Suchen)
    /** @type {number | null} */
    this._activeCaravanId = null;
    /** @type {number | null} */
    this._activePirateId = null;
    /** @type {number | null} */
    this._activeBarbarianId = null;
    /**
     * Patrouillen-Definitionen karthagischer Land- & See-Einheiten (Zero-GC im Basis-Tick).
     * @type {Array<{ unitId: number, pointA: { col: number, row: number }, pointB: { col: number, row: number }, headingToB: boolean }>}
     */
    this._carthagePatrols = [];

    // Vorallokierte Scratch-Arrays für Kampf-Auswertung (zero-GC im Basis-Tick!)
    /** @type {number[]} */
    this._defeatedIds = [];
    /** @type {Array<import('../units/unitTypes.js').UnitEntity>} */
    this._siegeAttackers = [];

    this._bindEvents();

    // Initiale Vertical-Slice- & Karthago-Akteure spawnen
    if (spawnCaravan) this.spawnCaravan();
    if (spawnPirate) this.spawnPirate();
    if (spawnBarbarian) this.spawnBarbarian();
    if (spawnCarthage) this.spawnCarthageForces();
  }

  /**
   * Verknüpft das FogOfWar-Modul für Sichtbarkeitsprüfung bei manueller Verfolgung.
   * @param {import('../fog/fogOfWar.js').FogOfWarModule | null} fogOfWar
   */
  setFogOfWar(fogOfWar) {
    this._fogOfWar = fogOfWar;
  }

  _bindEvents() {
    this._eventBus.on('time:baseTick', (payload) => {
      const tick = payload && typeof payload.tick === 'number' ? payload.tick : this._currentBaseTick + 1;
      this._onBaseTick(tick);
    });

    this._eventBus.on('time:dayTick', () => {
      this._onDayTick();
    });

    this._eventBus.on('politics:autocracyProclaimed', () => {
      this.spawnAutocracyCounterattack();
    });
  }

  /**
   * Löst nach Ausrufung des Prinzipats (ABOLISH_SENATE_AUTHORITY) sofort einen
   * starken republikanischen Gegenangriff aus dem Norden Richtung Rom aus.
   */
  spawnAutocracyCounterattack() {
    const camp = this._mapGrid.getPoi('barbarianCamp');
    const romePoi = this._mapGrid.getPoi('rome');
    if (!camp) return null;

    const rebel = this._unitsModule.spawnUnit({
      name: 'Republikanische Gegenarmee',
      faction: 'barbarians',
      type: 'barbarian',
      col: camp.col,
      row: camp.row,
    });
    rebel.maxHp = 150;
    rebel.hp = 150;
    rebel.attack = 18;
    rebel.nextRepathAtTick = this._currentBaseTick;

    if (this._activeBarbarianId === null) {
      this._activeBarbarianId = rebel.id;
    }

    if (romePoi) {
      this._unitsModule.issueMoveOrder(rebel.id, romePoi.col, romePoi.row);
    }

    this._gameState.pushLog(
      'system',
      'Republikanischer Gegenangriff!',
      'Senatstreue Rebellen marschieren aus dem Norden auf Rom!'
    );
    this._eventBus.emit('campaign:autocracyCounterattack', { unitId: rebel.id, name: rebel.name });
    return rebel;
  }

  /** @returns {import('../units/unitTypes.js').UnitEntity | null} */
  getActiveCaravan() {
    return this._activeCaravanId !== null ? this._unitsModule.getUnitById(this._activeCaravanId) : null;
  }

  /** @returns {import('../units/unitTypes.js').UnitEntity | null} */
  getActivePirate() {
    return this._activePirateId !== null ? this._unitsModule.getUnitById(this._activePirateId) : null;
  }

  /** @returns {import('../units/unitTypes.js').UnitEntity | null} */
  getActiveBarbarian() {
    return this._activeBarbarianId !== null ? this._unitsModule.getUnitById(this._activeBarbarianId) : null;
  }

  /**
   * Spawnt eine römische Getreide-Karawane in Syrakus und plant automatisch die A*-Route nach Ostia.
   */
  spawnCaravan() {
    const syracuse = this._mapGrid.getPoi('syracusePort');
    const ostia = this._mapGrid.getPoi('ostiaPort');
    if (!syracuse || !ostia) return null;

    const unit = this._unitsModule.spawnUnit({
      name: 'Getreide-Karawane',
      faction: 'rome',
      type: 'caravan',
      col: syracuse.col,
      row: syracuse.row,
    });
    this._activeCaravanId = unit.id;
    this.respawns.caravanReadyAtTick = -1;

    this._unitsModule.issueMoveOrder(unit.id, ostia.col, ostia.row);
    return unit;
  }

  /**
   * Spawnt Piraten-Korsaren an der Piratenbucht.
   */
  spawnPirate() {
    const cove = this._mapGrid.getPoi('pirateCove');
    if (!cove) return null;

    const unit = this._unitsModule.spawnUnit({
      name: 'Piraten-Korsaren',
      faction: 'pirates',
      type: 'pirate',
      col: cove.col,
      row: cove.row,
    });
    this._activePirateId = unit.id;
    this.respawns.pirateReadyAtTick = -1;
    unit.nextRepathAtTick = this._currentBaseTick;
    return unit;
  }

  /**
   * Spawnt den Barbaren-Kriegstrupp am Norditalien-Lager nahe der Alpen-Pässe.
   */
  spawnBarbarian() {
    const camp = this._mapGrid.getPoi('barbarianCamp');
    if (!camp) return null;

    const unit = this._unitsModule.spawnUnit({
      name: 'Barbaren-Kriegstrupp',
      faction: 'barbarians',
      type: 'barbarian',
      col: camp.col,
      row: camp.row,
    });
    this._activeBarbarianId = unit.id;
    this.respawns.barbarianReadyAtTick = -1;
    unit.nextRepathAtTick = Math.max(
      this._currentBaseTick,
      CAMPAIGN_CONFIG.BARBARIAN_ADVANCE_START_TICK
    );
    return unit;
  }

  /**
   * Spawnt stationierte & patrouillierende karthagische Streitkräfte auf geprüften
   * nordafrikanischen Stadt-, Lager- und Seehafen-Koordinaten (Karthago, Kap Bon, Kothon).
   */
  spawnCarthageForces() {
    if (typeof this._mapGrid.getCity !== 'function' || typeof this._mapGrid.getPort !== 'function') {
      return [];
    }

    const carthage = this._mapGrid.getCity('carthage');
    const utica = this._mapGrid.getCity('utica');
    const capBonCamp = this._mapGrid.getCity('capBonCamp');
    const numidianCamp = this._mapGrid.getCity('numidianCamp');
    const kothon = this._mapGrid.getPort('kothon');
    const uticaPort = this._mapGrid.getPort('uticaPort');

    /** @type {import('../units/unitTypes.js').UnitEntity[]} */
    const spawned = [];

    if (carthage) {
      const garrison = this._unitsModule.spawnUnit({
        name: 'Punische Hauptarmee',
        faction: 'carthage',
        type: 'carthageArmy',
        col: carthage.col,
        row: carthage.row,
      });
      garrison.nextRepathAtTick = this._currentBaseTick + 20;
      spawned.push(garrison);
      if (utica) {
        this._carthagePatrols.push({
          unitId: garrison.id,
          pointA: { col: carthage.col, row: carthage.row },
          pointB: { col: utica.col, row: utica.row },
          headingToB: true,
        });
      }
    }

    if (capBonCamp) {
      const campForce = this._unitsModule.spawnUnit({
        name: 'Feldheer Kap Bon',
        faction: 'carthage',
        type: 'carthageArmy',
        col: capBonCamp.col,
        row: capBonCamp.row,
      });
      campForce.nextRepathAtTick = this._currentBaseTick + 35;
      spawned.push(campForce);
      if (numidianCamp) {
        this._carthagePatrols.push({
          unitId: campForce.id,
          pointA: { col: capBonCamp.col, row: capBonCamp.row },
          pointB: { col: numidianCamp.col, row: numidianCamp.row },
          headingToB: true,
        });
      }
    }

    if (kothon) {
      const punicFleet = this._unitsModule.spawnUnit({
        name: 'Kothon-Kriegsflotte',
        faction: 'carthage',
        type: 'carthageFleet',
        shipClass: 'quinquereme',
        shipCount: 2,
        col: kothon.col,
        row: kothon.row,
      });
      punicFleet.nextRepathAtTick = this._currentBaseTick + 15;
      spawned.push(punicFleet);
      if (uticaPort) {
        this._carthagePatrols.push({
          unitId: punicFleet.id,
          pointA: { col: kothon.col, row: kothon.row },
          pointB: { col: uticaPort.col, row: uticaPort.row },
          headingToB: true,
        });
      }
    }

    return spawned;
  }

  /**
   * Liefert alle lebenden Einheiten der Fraktion 'carthage'.
   */
  getCarthageUnits() {
    const all = this._unitsModule.getAllUnits();
    /** @type {import('../units/unitTypes.js').UnitEntity[]} */
    const result = [];
    for (let i = 0; i < all.length; i++) {
      const u = all[i];
      if (u.alive && u.faction === 'carthage') result.push(u);
    }
    return result;
  }

  /**
   * Deterministische Patrouillen-KI für karthagische Land- & See-Einheiten im Golf von Tunis & Hinterland.
   * Nutzt strikt Integer-Ziel-Ticks (nextRepathAtTick) und vermeidet Allokationen im Basis-Tick.
   * @param {number} tick
   */
  _updateCarthageAI(tick) {
    const cities = typeof this._mapGrid.getAllCities === 'function' ? this._mapGrid.getAllCities() : null;
    const units = this._unitsModule.getAllUnits();

    for (let i = 0; i < this._carthagePatrols.length; i++) {
      const entry = this._carthagePatrols[i];
      const unit = this._unitsModule.getUnitById(entry.unitId);
      if (!unit || !unit.alive) continue;
      if (unit.combatState === 'fighting') continue;
      if (tick < unit.nextRepathAtTick) continue;

      if (unit.state === 'idle') {
        // Schutzpflicht: Unbewachte, von Rom besetzte punische Städte/Lager gezielt zurückerobern
        let recaptureTarget = null;
        if (unit.domain === 'land' && cities) {
          let bestDistSq = Infinity;
          for (let c = 0; c < cities.length; c++) {
            const city = cities[c];
            if (city.initialFaction !== 'carthage' || city.faction !== 'rome' || !city.occupied || city.razed) {
              continue;
            }
            if (this._hasRomanLandGuardNear(city, units, CAMPAIGN_CONFIG.OCCUPY_ORDER_RADIUS_SQ)) {
              continue;
            }
            const dx = city.col - unit.currPos.x;
            const dy = city.row - unit.currPos.y;
            const dSq = dx * dx + dy * dy;
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              recaptureTarget = city;
            }
          }
        }

        if (recaptureTarget) {
          this._unitsModule.issueMoveOrder(unit.id, recaptureTarget.col, recaptureTarget.row);
          unit.nextRepathAtTick = tick + CAMPAIGN_CONFIG.CARTHAGE_REPATH_TICKS;
          continue;
        }

        const target = entry.headingToB ? entry.pointB : entry.pointA;
        if (unit.currentTile.col === target.col && unit.currentTile.row === target.row) {
          entry.headingToB = !entry.headingToB;
        }
        const nextTarget = entry.headingToB ? entry.pointB : entry.pointA;
        this._unitsModule.issueMoveOrder(unit.id, nextTarget.col, nextTarget.row);
        entry.headingToB = !entry.headingToB;
        unit.nextRepathAtTick = tick + CAMPAIGN_CONFIG.CARTHAGE_REPATH_TICKS;
      } else {
        unit.nextRepathAtTick = tick + CAMPAIGN_CONFIG.CARTHAGE_REPATH_TICKS;
      }
    }
  }

  /**
   * Löst eine Hafen-ID (z. B. 'ostiaPort', 'portusOstiae' oder eroberte Küstenhäfen)
   * auf ein validiertes, passierbares See-Tile im Besitz der Fraktion auf.
   * @param {string} factionId
   * @param {string} [portId='ostiaPort']
   * @returns {{ id: string, portId: string, name: string, col: number, row: number } | null}
   */
  _resolveShipyardPort(factionId, portId = 'ostiaPort') {
    const requestedId = typeof portId === 'string' && portId ? portId : 'ostiaPort';
    let port = typeof this._mapGrid.getPort === 'function' ? this._mapGrid.getPort(requestedId) : null;

    if (!port && typeof this._mapGrid.getAllPorts === 'function') {
      const allPorts = this._mapGrid.getAllPorts();
      for (let i = 0; i < allPorts.length; i++) {
        if (allPorts[i].poiId === requestedId) {
          port = allPorts[i];
          break;
        }
      }
    }

    if (port) {
      if (port.faction !== factionId) {
        return null;
      }
      if (!this._mapGrid.isPassable(port.col, port.row, 'sea')) {
        return null;
      }
      return {
        id: port.id,
        portId: requestedId,
        name: port.name,
        col: port.col,
        row: port.row,
      };
    }

    // Fallback für POI 'ostiaPort' bei minimalen Test-Setups
    if (factionId === 'rome' && requestedId === 'ostiaPort') {
      const poi = this._mapGrid.getPoi('ostiaPort');
      if (poi && this._mapGrid.isPassable(poi.col, poi.row, 'sea')) {
        return {
          id: 'ostiaPort',
          portId: 'ostiaPort',
          name: poi.name || 'Hafen von Ostia',
          col: poi.col,
          row: poi.row,
        };
      }
    }

    return null;
  }

  /**
   * Legt einen deterministischen Schiffbau-Auftrag in `factions[faction].shipyardQueue` an.
   *
   * @param {object} params
   * @param {string} [params.faction='rome']
   * @param {string} [params.portId='ostiaPort']
   * @param {import('../units/unitTypes.js').ShipClassKey | string} params.shipClass
   */
  enqueueShipBuild({ faction = 'rome', portId = 'ostiaPort', shipClass }) {
    const factionObj = this._gameState.factions[faction];
    if (!factionObj) {
      return { ok: false, reason: 'Ungültige Fraktion' };
    }

    const spec = SHIP_CLASSES[/** @type {import('../units/unitTypes.js').ShipClassKey} */ (shipClass)];
    if (!spec || spec.isPoolOnly) {
      return { ok: false, reason: 'Ungültige Schiffsklasse' };
    }

    const resolvedPort = this._resolveShipyardPort(faction, portId);
    if (!resolvedPort) {
      return { ok: false, reason: 'Ungültiger Hafen' };
    }

    const politics = ensureCuriaPolitics(factionObj);
    const researchBonuses = getResearchBonuses(this._gameState, faction);
    const cost = Math.max(1, Math.round(spec.buildCost * researchBonuses.shipCostMult));
    const buildTicks = Math.max(10, Math.round(spec.buildTicks * researchBonuses.shipBuildTimeMult));
    if (!politics || politics.treasury < cost) {
      return {
        ok: false,
        reason: 'Nicht genug Gold',
        requiredGold: cost,
        treasury: politics ? politics.treasury : 0,
      };
    }

    politics.treasury = Math.max(0, Math.round(politics.treasury - cost));

    if (!Array.isArray(factionObj.shipyardQueue)) {
      factionObj.shipyardQueue = [];
    }
    const queue = factionObj.shipyardQueue;

    let lastReadyAtTick = -1;
    for (let i = 0; i < queue.length; i++) {
      const existing = queue[i];
      if (existing.resolvedPortId === resolvedPort.id && existing.readyAtBaseTick > lastReadyAtTick) {
        lastReadyAtTick = existing.readyAtBaseTick;
      }
    }

    const baseStartTick =
      lastReadyAtTick >= this._currentBaseTick ? lastReadyAtTick : this._currentBaseTick;
    const readyAtBaseTick = baseStartTick + buildTicks;

    const order = {
      id: this._nextShipyardOrderId++,
      faction,
      portId: resolvedPort.portId,
      resolvedPortId: resolvedPort.id,
      portName: resolvedPort.name,
      shipClass: spec.key,
      label: spec.label,
      buildCost: cost,
      buildTicks,
      startedAtBaseTick: this._currentBaseTick,
      readyAtBaseTick,
      col: resolvedPort.col,
      row: resolvedPort.row,
    };

    queue.push(order);

    this._eventBus.emit('shipyard:queued', { faction, order, treasury: politics.treasury });
    this._eventBus.emit('politics:curiaUpdated', { factionId: faction, treasury: politics.treasury });

    return {
      ok: true,
      order,
      treasury: politics.treasury,
    };
  }

  /**
   * Verarbeitet fällige Werft-Aufträge deterministisch im Basis-Tick (zero-GC bei leerer/wartender Queue).
   * @param {number} tick
   */
  _processShipyardQueue(tick) {
    const rome = this._gameState.factions.rome;
    if (!rome || !Array.isArray(rome.shipyardQueue) || rome.shipyardQueue.length === 0) {
      return;
    }

    const queue = rome.shipyardQueue;
    for (let i = 0; i < queue.length; ) {
      const order = queue[i];
      if (tick < order.readyAtBaseTick) {
        i += 1;
        continue;
      }

      queue.splice(i, 1);

      const spec = SHIP_CLASSES[/** @type {import('../units/unitTypes.js').ShipClassKey} */ (order.shipClass)];
      if (!spec || spec.isPoolOnly) continue;

      const resolvedPort = this._resolveShipyardPort(order.faction, order.portId);
      const spawnCol = resolvedPort ? resolvedPort.col : order.col;
      const spawnRow = resolvedPort ? resolvedPort.row : order.row;
      if (!this._mapGrid.isPassable(spawnCol, spawnRow, 'sea')) continue;

      const fleetNum = toRomanNumeral(this._nextShipyardFleetNum++);
      const unit = this._unitsModule.spawnUnit({
        name: `Classis ${fleetNum} (${spec.label})`,
        faction: order.faction,
        allegiance: 'senate',
        type: 'fleet',
        shipClass: spec.key,
        shipCount: 1,
        col: spawnCol,
        row: spawnRow,
      });

      unit.prevPos.x = unit.currPos.x;
      unit.prevPos.y = unit.currPos.y;
      unit.state = 'idle';
      unit.fogDirty = true;

      if (rome.fogOfWar) {
        rome.fogOfWar.fogDirty = true;
      }

      this._eventBus.emit('shipyard:completed', {
        faction: order.faction,
        order,
        unit,
      });
    }
  }

  /**
   * Löst eine Stadt-ID ('rome' oder eroberte, nicht zerstörte Stadt der Fraktion)
   * auf ein validiertes, passierbares Land-Tile auf.
   * @param {string} factionId
   * @param {string} [cityId='rome']
   * @returns {{ id: string, cityId: string, name: string, col: number, row: number } | null}
   */
  _resolveBarracksCity(factionId, cityId = 'rome') {
    const requestedId = typeof cityId === 'string' && cityId ? cityId : 'rome';
    const city = typeof this._mapGrid.getCity === 'function' ? this._mapGrid.getCity(requestedId) : null;

    if (city) {
      if (city.faction !== factionId || city.razed || city.type === 'camp') {
        return null;
      }
      if (!this._mapGrid.isPassable(city.col, city.row, 'land')) {
        return null;
      }
      return {
        id: city.id,
        cityId: requestedId,
        name: city.name,
        col: city.col,
        row: city.row,
      };
    }

    // Fallback für POI 'rome' bei minimalen Test-Setups
    if (factionId === 'rome' && requestedId === 'rome') {
      const poi = this._mapGrid.getPoi('rome');
      if (poi && this._mapGrid.isPassable(poi.col, poi.row, 'land')) {
        return {
          id: 'rome',
          cityId: 'rome',
          name: poi.name || 'Rom',
          col: poi.col,
          row: poi.row,
        };
      }
    }

    return null;
  }

  /**
   * Legt einen deterministischen Land-Aushebungsauftrag in `factions[faction].barracksQueue` an.
   *
   * @param {object} params
   * @param {string} [params.faction='rome']
   * @param {string} [params.cityId='rome']
   * @param {import('../units/unitTypes.js').LandClassKey | string} params.landClass
   * @param {'senate' | 'personal'} [params.allegiance='senate']
   */
  enqueueLandUnitBuild({ faction = 'rome', cityId = 'rome', landClass, allegiance = 'senate' }) {
    const factionObj = this._gameState.factions[faction];
    if (!factionObj) {
      return { ok: false, reason: 'Ungültige Fraktion' };
    }

    const spec = LAND_CLASSES[/** @type {import('../units/unitTypes.js').LandClassKey} */ (landClass)];
    if (!spec) {
      return { ok: false, reason: 'Ungültige Land-Truppenklasse' };
    }

    const resolvedCity = this._resolveBarracksCity(faction, cityId);
    if (!resolvedCity) {
      return { ok: false, reason: 'Ungültige Stadt' };
    }

    /** @type {'senate' | 'personal'} */
    const resolvedAllegiance = allegiance === 'personal' ? 'personal' : 'senate';
    const politics = ensureCuriaPolitics(factionObj);
    const curia = computeCuriaSeats(politics);

    if (
      spec.requiresMandate === true &&
      politics &&
      politics.senateMode === 'republic' &&
      resolvedAllegiance !== 'personal' &&
      curia.loyalSeats < 16
    ) {
      return {
        ok: false,
        reason: 'Senatsmehrheit für volle Legion erforderlich',
        loyalSeats: curia.loyalSeats,
        requiredSeats: 16,
      };
    }

    let personalSurcharge = 0;
    let optimatesPenalty = 0;
    if (resolvedAllegiance === 'personal') {
      if (spec.key === 'legio') {
        personalSurcharge = 40;
        optimatesPenalty = 6;
      } else if (spec.key === 'cohors') {
        personalSurcharge = 25;
        optimatesPenalty = 3;
      } else {
        personalSurcharge = 15;
        optimatesPenalty = 3;
      }
    }

    const totalCost = spec.buildCost + personalSurcharge;
    if (!politics || politics.treasury < totalCost) {
      return {
        ok: false,
        reason: 'Nicht genug Gold',
        requiredGold: totalCost,
        treasury: politics ? politics.treasury : 0,
      };
    }

    politics.treasury = Math.max(0, Math.round(politics.treasury - totalCost));
    if (optimatesPenalty > 0) {
      politics.factions.optimates = clamp(politics.factions.optimates - optimatesPenalty, 0, 100);
      syncSenateFromCuria(factionObj);
    }

    if (!Array.isArray(factionObj.barracksQueue)) {
      factionObj.barracksQueue = [];
    }
    const queue = factionObj.barracksQueue;

    let lastReadyAtTick = -1;
    for (let i = 0; i < queue.length; i++) {
      const existing = queue[i];
      if (existing.resolvedCityId === resolvedCity.id && existing.readyAtBaseTick > lastReadyAtTick) {
        lastReadyAtTick = existing.readyAtBaseTick;
      }
    }

    const effectiveBuildTicks = getCityRecruitTicks(
      this._gameState,
      resolvedCity.id,
      spec.buildTicks,
      this._mapGrid
    );
    const baseStartTick =
      lastReadyAtTick >= this._currentBaseTick ? lastReadyAtTick : this._currentBaseTick;
    const readyAtBaseTick = baseStartTick + effectiveBuildTicks;

    const order = {
      id: this._nextBarracksOrderId++,
      faction,
      cityId: resolvedCity.cityId,
      resolvedCityId: resolvedCity.id,
      cityName: resolvedCity.name,
      landClass: spec.key,
      label: spec.label,
      allegiance: resolvedAllegiance,
      buildCost: totalCost,
      baseBuildCost: spec.buildCost,
      personalSurcharge,
      buildTicks: effectiveBuildTicks,
      startedAtBaseTick: this._currentBaseTick,
      readyAtBaseTick,
      col: resolvedCity.col,
      row: resolvedCity.row,
    };

    queue.push(order);

    this._eventBus.emit('barracks:queued', { faction, order, treasury: politics.treasury });
    this._eventBus.emit('politics:curiaUpdated', { factionId: faction, treasury: politics.treasury });

    return {
      ok: true,
      order,
      treasury: politics.treasury,
    };
  }

  /**
   * Reiht einen Gebäude-Ausbauauftrag in `factions[faction].constructionQueue` ein.
   *
   * @param {object} params
   * @param {string} [params.faction='rome']
   * @param {string} [params.cityId='rome']
   * @param {string} params.buildingId
   */
  enqueueBuildingConstruction({ faction = 'rome', cityId = 'rome', buildingId }) {
    return enqueueBuildingConstruction(this._gameState, {
      faction,
      cityId,
      buildingId,
      currentBaseTick: this._currentBaseTick,
      mapGrid: this._mapGrid,
      eventBus: this._eventBus,
    });
  }

  /**
   * Verarbeitet fällige Kasernen-Aufträge deterministisch im Basis-Tick (zero-GC bei leerer/wartender Queue).
   * @param {number} tick
   */
  _processBarracksQueue(tick) {
    const rome = this._gameState.factions.rome;
    if (!rome || !Array.isArray(rome.barracksQueue) || rome.barracksQueue.length === 0) {
      return;
    }

    const queue = rome.barracksQueue;
    for (let i = 0; i < queue.length; ) {
      const order = queue[i];
      if (tick < order.readyAtBaseTick) {
        i += 1;
        continue;
      }

      queue.splice(i, 1);

      const spec = LAND_CLASSES[/** @type {import('../units/unitTypes.js').LandClassKey} */ (order.landClass)];
      if (!spec) continue;

      const resolvedCity = this._resolveBarracksCity(order.faction, order.cityId);
      const spawnCol = resolvedCity ? resolvedCity.col : order.col;
      const spawnRow = resolvedCity ? resolvedCity.row : order.row;
      if (!this._mapGrid.isPassable(spawnCol, spawnRow, 'land')) continue;

      const unit = this._unitsModule.spawnUnit({
        name: this._allocateNextLandUnitName(spec.key),
        faction: order.faction,
        allegiance: order.allegiance === 'personal' ? 'personal' : 'senate',
        type: 'legion',
        landClass: spec.key,
        heroId: null,
        col: spawnCol,
        row: spawnRow,
      });

      unit.prevPos.x = unit.currPos.x;
      unit.prevPos.y = unit.currPos.y;
      unit.state = 'idle';
      unit.fogDirty = true;
      unit.heroId = unit.heroId ?? null;

      if (rome.fogOfWar) {
        rome.fogOfWar.fogDirty = true;
      }

      this._eventBus.emit('barracks:completed', {
        faction: order.faction,
        order,
        unit,
      });
    }
  }

  /**
   * Vergibt deterministisch den nächsten freien römischen Verbandsnamen
   * (z. B. "Centuria I", "Cohors II", "Legio II") ohne Kollision mit bestehenden Einheiten.
   * @param {import('../units/unitTypes.js').LandClassKey} landClass
   * @returns {string}
   */
  _allocateNextLandUnitName(landClass) {
    const prefix =
      landClass === 'centuria' ? 'Centuria' : landClass === 'cohors' ? 'Cohors' : 'Legio';
    const units = this._unitsModule.getAllUnits();
    let num = this._nextLandUnitNum[landClass] || 1;

    // Sicherstellen, dass kein bereits vergebener Name (inkl. z. B. "Legio I Italica") doppelt entsteht
    for (let guard = 0; guard < 1000; guard++) {
      const candidate = `${prefix} ${toRomanNumeral(num)}`;
      let taken = false;
      for (let i = 0; i < units.length; i++) {
        const u = units[i];
        if (!u || !u.alive) continue;
        if (u.name === candidate || u.name.startsWith(`${candidate} `)) {
          taken = true;
          break;
        }
      }
      num += 1;
      if (!taken) {
        this._nextLandUnitNum[landClass] = num;
        return candidate;
      }
    }

    this._nextLandUnitNum[landClass] = num;
    return `${prefix} ${toRomanNumeral(num - 1)}`;
  }

  /**
   * Verschmilzt kleine römische Land-Trupps zu einer Kohorte (2/4 oder 3/4) oder Legion (4/4)
   * ohne Masse-/Heilungs-/Unterhalts-Exploit.
   *
   * @param {object} params
   * @param {string} [params.faction='rome']
   * @param {number} params.targetUnitId
   * @param {number[]} params.sourceUnitIds
   * @param {'senate' | 'personal'} [params.allegiance]
   */
  mergeUnits({ faction = 'rome', targetUnitId, sourceUnitIds, allegiance }) {
    if (faction !== 'rome') {
      return { ok: false, reason: 'Ungültige Fraktion' };
    }

    const rome = this._gameState.factions.rome;
    if (!rome) {
      return { ok: false, reason: 'Ungültige Fraktion' };
    }

    const preview = getMergePreview(this._gameState, targetUnitId, sourceUnitIds);
    if (!preview.valid) {
      return { ok: false, reason: preview.reason || 'Verschmelzen nicht möglich' };
    }

    const targetUnit = this._unitsModule.getUnitById(targetUnitId);
    if (!targetUnit) {
      return { ok: false, reason: 'Ungültige römische Land-Einheit' };
    }

    /** @type {Array<import('../units/unitTypes.js').UnitEntity>} */
    const participants = [targetUnit];
    for (let i = 0; i < sourceUnitIds.length; i++) {
      const src = this._unitsModule.getUnitById(sourceUnitIds[i]);
      if (!src) {
        return { ok: false, reason: 'Ungültige römische Land-Einheit' };
      }
      participants.push(src);
    }

    let hasPersonal = false;
    /** @type {string | null} */
    let preservedHeroId = null;
    for (let i = 0; i < participants.length; i++) {
      const u = participants[i];
      if (u.allegiance === 'personal') {
        hasPersonal = true;
      }
      const hId = u.heroId ?? null;
      if (hId !== null && hId !== '') {
        preservedHeroId = hId;
      }
    }

    const politics = ensureCuriaPolitics(rome);
    const curia = politics ? computeCuriaSeats(politics) : null;
    /** @type {'senate' | 'personal'} */
    let resolvedAllegiance = hasPersonal ? 'personal' : 'senate';
    let clientCostPaid = 0;

    if (!hasPersonal && preview.requiresPersonalClient) {
      if (allegiance !== 'personal') {
        return {
          ok: false,
          reason: 'Senatsmehrheit für volle Legion erforderlich',
          loyalSeats: curia ? curia.loyalSeats : 0,
          requiredSeats: 16,
        };
      }
      if (!politics || politics.treasury < MERGE_LEGIO_CLIENT_COST) {
        return {
          ok: false,
          reason: 'Nicht genug Gold',
          requiredGold: MERGE_LEGIO_CLIENT_COST,
          treasury: politics ? politics.treasury : 0,
        };
      }
      politics.treasury = Math.max(0, Math.round(politics.treasury - MERGE_LEGIO_CLIENT_COST));
      politics.factions.optimates = clamp(
        politics.factions.optimates - MERGE_LEGIO_OPTIMATES_PENALTY,
        0,
        100
      );
      syncSenateFromCuria(rome);
      resolvedAllegiance = 'personal';
      clientCostPaid = MERGE_LEGIO_CLIENT_COST;
    }

    const prevLandClass = targetUnit.landClass;

    // 1) Lineare Zielwerte anwenden & HP ohne Gratis-Heilung summieren
    applyMergedLandStats(targetUnit, preview.totalWeight, {
      isNew: false,
      gameState: this._gameState,
    });
    targetUnit.hp = preview.combinedHp;
    targetUnit.allegiance = resolvedAllegiance;
    targetUnit.heroId = preservedHeroId;

    // 2) Namens-Upgrade bei Klassenaufstieg
    if (targetUnit.landClass === 'legio' && prevLandClass !== 'legio') {
      targetUnit.name = this._allocateNextLandUnitName('legio');
    } else if (targetUnit.landClass === 'cohors' && prevLandClass === 'centuria') {
      targetUnit.name = this._allocateNextLandUnitName('cohors');
    }

    // 3) Quell-Einheiten sauber entfernen & Auswahl-/Zielreferenzen bereinigen
    const removedSet = new Set(sourceUnitIds);
    for (let i = 0; i < sourceUnitIds.length; i++) {
      this._unitsModule.removeUnit(sourceUnitIds[i]);
    }

    if (preservedHeroId !== null) {
      syncHeroAfterMerge(this._gameState, preservedHeroId, targetUnit.id, sourceUnitIds, 'rome');
    }

    if (this._gameState.units) {
      if (removedSet.has(this._gameState.units.selectedUnitId)) {
        this._gameState.units.selectedUnitId = targetUnit.id;
      }
      if (Array.isArray(this._gameState.units.selectedUnitIds)) {
        this._gameState.units.selectedUnitIds = this._gameState.units.selectedUnitIds.filter(
          (id) => !removedSet.has(id)
        );
      }
    }

    const remainingUnits = this._unitsModule.getAllUnits();
    for (let i = 0; i < remainingUnits.length; i++) {
      const other = remainingUnits[i];
      if (other.interceptTargetId !== null && removedSet.has(other.interceptTargetId)) {
        other.interceptTargetId = null;
      }
    }

    // 4) Formierungszeit (Integer-Ziel-Tick) & Marsch-/Angriffsrouten löschen
    const currentBaseTick = Math.max(
      this._currentBaseTick,
      this._gameState?.units?.baseTicksProcessed || 0
    );
    const formationTicks =
      preview.totalWeight === 4 ? MERGE_FORMATION_TICKS_LEGIO : MERGE_FORMATION_TICKS_COHORS;

    this._unitsModule.cancelOrder(targetUnit.id);
    targetUnit.path.length = 0;
    targetUnit.pathIndex = 0;
    targetUnit.interceptTargetId = null;
    targetUnit.targetId = null;
    targetUnit.conquestMode = null;
    targetUnit.patrolZone = null;
    targetUnit.prevPos.x = targetUnit.currPos.x;
    targetUnit.prevPos.y = targetUnit.currPos.y;
    targetUnit.formingUntilBaseTick = currentBaseTick + formationTicks;
    targetUnit.state = 'forming';
    targetUnit.fogDirty = true;

    if (rome.fogOfWar) {
      rome.fogOfWar.fogDirty = true;
    }

    this._eventBus.emit('units:merged', {
      faction: 'rome',
      targetUnitId: targetUnit.id,
      removedUnitIds: [...sourceUnitIds],
      totalWeight: preview.totalWeight,
      landClass: targetUnit.landClass,
      allegiance: resolvedAllegiance,
      formingUntilBaseTick: targetUnit.formingUntilBaseTick,
      formationTicks,
      clientCostPaid,
    });

    if (clientCostPaid > 0 && politics) {
      this._eventBus.emit('politics:curiaUpdated', {
        factionId: 'rome',
        treasury: politics.treasury,
      });
    }

    return {
      ok: true,
      unit: targetUnit,
      unitId: targetUnit.id,
      removedUnitIds: [...sourceUnitIds],
      totalWeight: preview.totalWeight,
      landClass: targetUnit.landClass,
      allegiance: resolvedAllegiance,
      formingUntilBaseTick: targetUnit.formingUntilBaseTick,
      formationTicks,
      formationDays: formationTicks / 10,
      clientCostPaid,
    };
  }

  /**
   * Prüft im Basis-Tick deterministisch (zero-GC), ob laufende Truppen-Formierungen
   * ihren Integer-Ziel-Tick erreicht haben.
   * @param {number} tick
   */
  _processFormations(tick) {
    const units = this._unitsModule.getAllUnits();
    const count = units.length;
    for (let i = 0; i < count; i++) {
      const unit = units[i];
      if (
        unit.alive &&
        unit.state === 'forming' &&
        typeof unit.formingUntilBaseTick === 'number' &&
        unit.formingUntilBaseTick > 0 &&
        tick >= unit.formingUntilBaseTick
      ) {
        unit.formingUntilBaseTick = 0;
        unit.state = 'idle';
        const toastText = `${unit.name} formiert und einsatzbereit`;
        this._eventBus.emit('units:formationCompleted', {
          unitId: unit.id,
          faction: unit.faction,
          name: unit.name,
          toastText,
        });
      }
    }
  }

  /**
   * Basis-Tick des Spielkreislaufs (läuft NACH UnitsModule, VOR FogOfWarModule).
   * Strikt zero-GC in stabiler ID-Reihenfolge.
   * @param {number} tick
   */
  _onBaseTick(tick) {
    this._currentBaseTick = tick;

    // 1) Geplante Respawns, Werft-, Kasernen-, Bau-Aufträge & Truppen-Formierungen über Integer-Ziel-Ticks ausführen
    this._processRespawns(tick);
    this._processShipyardQueue(tick);
    this._processBarracksQueue(tick);
    processConstructionQueue(this._gameState, tick, this._mapGrid, this._eventBus);
    this._processFormations(tick);

    // 2) Karawanen-Ankunft an Ostia prüfen
    this._checkCaravanDelivery(tick);

    // 3) Flottillen-Abfang aus Patrouillenzonen (nutzt isTileInPatrolZone)
    this._updateFleetInterceptions(tick);

    // 4) Piraten-, Barbaren- & Karthago-KI (gestaffelt per Integer-Repath-Cooldown)
    this._updatePirateAI(tick);
    this._updateBarbarianAI(tick);
    this._updateCarthageAI(tick);

    // 5) Land- & Seekampf inkl. Städte-/Lager-Belagerung (simultan alle 5 Basis-Ticks, deterministisch via Mulberry32)
    this._updateCombat(tick);

    // 6) Absicherung Meilenstein-Freischaltung Kriegshelden (Zero-GC nach Freischaltung)
    checkHeroUnlockMilestones(this._gameState, this._mapGrid, tick, this._eventBus);
  }

  /**
   * Tages-Tick: Zentrale Getreide-Bilanz (Eigenproduktion, Gebäude, Grundverbrauch, Truppen- & Provinz-Unterhalt),
   * Gebäude-Goldeinnahmen (Macellum), besetzte Städte/Stützpunkte (Steuern, Garnisons-Sold, Loyalität & Aufstandsrisiko),
   * Hunger-Malus bei grain === 0, Militär-Sold aus Treasury, Populares-Kopplung & Senatsblockade bei HP-Regeneration.
   */
  _onDayTick() {
    const rome = this._gameState.factions.rome;
    if (!rome) return;
    checkHeroUnlockMilestones(this._gameState, this._mapGrid, this._currentBaseTick, this._eventBus);
    const politics = ensureCuriaPolitics(rome);
    const units = this._unitsModule.getAllUnits();

    const grainEconomy = getRomeGrainEconomy(this._gameState, this._mapGrid);
    rome.maxGrain = grainEconomy.maxGrain;
    if (politics) {
      politics.lastDailyMilitaryGrainUpkeep = grainEconomy.armyConsumption;
    }

    rome.grain = clamp(
      rome.grain + grainEconomy.netPerDay,
      CAMPAIGN_CONFIG.GRAIN_MIN,
      grainEconomy.maxGrain
    );

    let curiaChanged = false;

    // Gebäude-Goldeinnahmen (Macellum) sauber auf Treasury gutschreiben
    const buildingGoldIncome = getRomeBuildingGoldIncome(this._gameState, this._mapGrid);
    if (politics) {
      politics.lastDailyBuildingGoldIncome = buildingGoldIncome;
      if (buildingGoldIncome > 0) {
        politics.treasury = Math.max(0, Math.round(politics.treasury + buildingGoldIncome));
        curiaChanged = true;
      }
    }

    // Besetzte Städte & Stützpunkte: Steuereinnahmen, Garnisons-Sold, Loyalität & Aufstände
    if (this._updateOccupiedCitiesDaily(rome, politics, units)) {
      curiaChanged = true;
    }

    if (rome.grain <= CURIA_CONFIG.FAMINE_CRISIS_GRAIN_THRESHOLD) {
      rome.lowGrainDays = (rome.lowGrainDays || 0) + 1;
    } else {
      rome.lowGrainDays = 0;
    }

    if (rome.grain === 0) {
      if (politics) {
        const popLoss = politics.stance === 'populares' ? 3 : 5;
        politics.factions.populares = clamp(politics.factions.populares - popLoss, 0, 100);
        curiaChanged = true;
      }
    } else if (rome.grain > 80 && politics) {
      const nextPop = clamp(politics.factions.populares + 1, 0, 100);
      if (nextPop !== politics.factions.populares) {
        politics.factions.populares = nextPop;
        curiaChanged = true;
      }
    }

    // HOI4-Stil Volkszufriedenheits-Tages-Drift (0..100, 2 Nachkommastellen) + Breakdown für HUD
    const peopleDrift = computePeopleDailyDrift(this._gameState, 'rome');
    rome.people = clamp(
      round2((Number.isFinite(rome.people) ? rome.people : 0) + peopleDrift.totalDrift),
      CAMPAIGN_CONFIG.POLITICAL_MIN,
      CAMPAIGN_CONFIG.POLITICAL_MAX
    );
    rome.peopleDailyDrift = peopleDrift.totalDrift;
    rome.peopleDriftBreakdown = peopleDrift.breakdown;

    if (politics) {
      const militaryUpkeep = computeMilitaryUpkeep(this._gameState, 'rome', units);
      const senateActive = politics.senateMode !== 'autocracy';
      let excess = 0;
      let totalUpkeepCost = militaryUpkeep;

      if (senateActive) {
        excess = Math.max(0, militaryUpkeep - politics.militaryBudgetCap);
        totalUpkeepCost = militaryUpkeep + excess;
        politics.budgetExceeded = excess > 0;
      } else {
        // Freier Goldtopf nach Senats-Entmachtung: kein Cap, kein Straf-Sold, 1:1 aus Treasury
        politics.budgetExceeded = false;
      }

      politics.lastDailyMilitaryUpkeep = militaryUpkeep;
      politics.lastDailyPenaltyUpkeep = excess;

      if (totalUpkeepCost > 0) {
        politics.treasury = Math.max(0, politics.treasury - totalUpkeepCost);
        curiaChanged = true;
      }
    }

    if (curiaChanged) {
      syncSenateFromCuria(rome);
      this._eventBus.emit('politics:curiaUpdated', { factionId: 'rome' });
    }

    const blockaded = isSenateSupplyBlockaded(rome);

    // Überlebende römische Einheiten regenerieren außerhalb von Gefechten +5 HP/Tag:
    // Bei Senatsblockade (loyalSeats < 16 & republic) regenerieren 'senate'-Truppen NICHT;
    // 'personal'-Klientel-Truppen regenerieren unabhängig vom Senat weiter.
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.faction === 'rome' && u.alive && u.combatState === 'none' && u.hp < u.maxHp) {
        if (u.allegiance === 'personal' || !blockaded) {
          u.hp = Math.min(u.maxHp, u.hp + CAMPAIGN_CONFIG.DAILY_ROME_HEAL_HP);
        }
      }
    }
  }

  /** @param {number} tick */
  _processRespawns(tick) {
    if (this.respawns.caravanReadyAtTick >= 0 && tick >= this.respawns.caravanReadyAtTick) {
      this.spawnCaravan();
    }
    if (this.respawns.pirateReadyAtTick >= 0 && tick >= this.respawns.pirateReadyAtTick) {
      this.spawnPirate();
    }
    if (this.respawns.barbarianReadyAtTick >= 0 && tick >= this.respawns.barbarianReadyAtTick) {
      const barbCamp =
        typeof this._mapGrid.getCity === 'function' ? this._mapGrid.getCity('barbarianCamp') : null;
      if (barbCamp && (barbCamp.razed || barbCamp.faction === 'rome')) {
        this.respawns.barbarianReadyAtTick = tick + CAMPAIGN_CONFIG.CAMP_RESPAWN_BLOCKED_RETRY_TICKS;
      } else {
        this.spawnBarbarian();
      }
    }

    // Geräumte feindliche Lager über Integer-Respawn-Cooldown wiederherstellen (falls kein römisches Heer direkt davor steht)
    if (typeof this._mapGrid.getAllCities === 'function') {
      const cities = this._mapGrid.getAllCities();
      const units = this._unitsModule.getAllUnits();
      for (let i = 0; i < cities.length; i++) {
        const city = cities[i];
        if (
          city.type === 'camp' &&
          city.razed &&
          city.respawnReadyAtTick >= 0 &&
          tick >= city.respawnReadyAtTick
        ) {
          if (this._hasRomanLandGuardNear(city, units, CAMPAIGN_CONFIG.COMBAT_RANGE_SQ)) {
            city.respawnReadyAtTick = tick + CAMPAIGN_CONFIG.CAMP_RESPAWN_BLOCKED_RETRY_TICKS;
            continue;
          }
          city.razed = false;
          city.occupied = false;
          city.garrisonHp = city.maxGarrisonHp;
          city.loyalty = city.initialLoyalty;
          city.respawnReadyAtTick = -1;
          city.nextCombatAtTick = 0;
          city.revoltRiskDays = 0;
          this._setCityOwnership(city, city.initialFaction);
          this._gameState.pushLog('system', `${city.name} neu besetzt`, 'Feindliche Truppen haben das Lager wieder errichtet');
          this._eventBus.emit('campaign:campRespawned', {
            targetId: city.id,
            name: city.name,
            faction: city.faction,
            tick,
          });
        }
      }
    }

    const romanQueue = this.respawns.romanQueue;
    for (let i = romanQueue.length - 1; i >= 0; i--) {
      const entry = romanQueue[i];
      if (tick >= entry.readyAtTick) {
        romanQueue.splice(i, 1);
        this._spawnRomanReplacement(entry.spec);
      }
    }
  }

  /**
   * Stellt eine versenkte/besiegte römische Einheit (Flottille oder Legion) mit vollen HP,
   * identischem Schiffstyp/shipCount/allegiance und prevPos === currPos an ihrem Start-POI bei Rom wieder her.
   * @param {{ id: number, name: string, faction: string, allegiance?: 'senate' | 'personal', type: 'legion' | 'fleet', shipClass: any, shipCount: number }} spec
   */
  _spawnRomanReplacement(spec) {
    const poiId = spec.type === 'fleet' ? 'ostiaPort' : 'rome';
    const poi = this._mapGrid.getPoi(poiId);
    if (!poi) return null;

    return this._unitsModule.spawnUnit({
      id: spec.id,
      name: spec.name,
      faction: spec.faction,
      allegiance: spec.allegiance || 'senate',
      type: spec.type,
      shipClass: spec.type === 'fleet' ? spec.shipClass : undefined,
      shipCount: spec.type === 'fleet' ? spec.shipCount : undefined,
      col: poi.col,
      row: poi.row,
    });
  }

  /** @param {number} tick */
  _checkCaravanDelivery(tick) {
    const caravan = this.getActiveCaravan();
    if (!caravan || !caravan.alive) return;

    const ostia = this._mapGrid.getPoi('ostiaPort');
    if (!ostia) return;

    const dx = caravan.currPos.x - ostia.col;
    const dy = caravan.currPos.y - ostia.row;
    const arrived =
      (caravan.currentTile.col === ostia.col && caravan.currentTile.row === ostia.row) ||
      dx * dx + dy * dy <= CAMPAIGN_CONFIG.CARAVAN_ARRIVAL_DIST_SQ;

    if (!arrived) return;

    const rome = this._gameState.factions.rome;
    const maxGrain = getRomeMaxGrain(this._gameState, this._mapGrid);
    rome.maxGrain = maxGrain;
    rome.grain = clamp(
      rome.grain + CAMPAIGN_CONFIG.CARAVAN_DELIVER_GRAIN,
      CAMPAIGN_CONFIG.GRAIN_MIN,
      maxGrain
    );
    rome.people = clamp(
      rome.people + CAMPAIGN_CONFIG.CARAVAN_DELIVER_PEOPLE,
      CAMPAIGN_CONFIG.POLITICAL_MIN,
      CAMPAIGN_CONFIG.POLITICAL_MAX
    );
    rome.stats.caravansDelivered += 1;

    const politics = ensureCuriaPolitics(rome);
    if (politics) {
      politics.treasury += CURIA_CONFIG.CARAVAN_TREASURY_REWARD;
      politics.factions.populares = clamp(politics.factions.populares + 4, 0, 100);
      syncSenateFromCuria(rome);
    }

    this._activeCaravanId = null;
    this._unitsModule.removeUnit(caravan.id);
    this.respawns.caravanReadyAtTick = tick + CAMPAIGN_CONFIG.CARAVAN_RESPAWN_TICKS;

    this._gameState.pushLog('system', 'Getreide geliefert', `+${CAMPAIGN_CONFIG.CARAVAN_DELIVER_GRAIN} Getreide in Ostia`);
    this._eventBus.emit('campaign:caravanDelivered', { tick, grain: rome.grain });
  }

  /**
   * Behandelt sowohl automatisches Flottillen-Abfangen aus Patrouillenzonen als auch
   * manuelle Verfolgung per ATTACK_UNIT (Land & See, 10-Tick-Repath, Abbruch bei Nebelverlust).
   * @param {number} tick
   */
  _updateFleetInterceptions(tick) {
    const units = this._unitsModule.getAllUnits();
    const count = units.length;
    const devFogDisabled = Boolean(this._gameState.dev && this._gameState.dev.fogDisabled);

    for (let i = 0; i < count; i++) {
      const unit = units[i];
      if (unit.faction !== 'rome' || !unit.alive) continue;

      // 1) Manuelle Verfolgung (ATTACK_UNIT -> state === 'intercepting' ohne patrolZone, Land & See)
      if (unit.state === 'intercepting' && !unit.patrolZone) {
        const target =
          unit.interceptTargetId !== null
            ? this._unitsModule.getUnitById(unit.interceptTargetId)
            : null;

        // Ziel besiegt oder verschwunden -> sauber auf 'idle'
        if (!target || !target.alive) {
          unit.interceptTargetId = null;
          unit.path.length = 0;
          unit.pathIndex = 0;
          unit.state = 'idle';
          continue;
        }

        // Ziel im Kriegsnebel verschwunden (bei aktivem Nebel) -> Verfolgung abbrechen, letzte bekannte Position anlaufen
        if (
          !devFogDisabled &&
          this._fogOfWar &&
          !this._fogOfWar.isUnitVisibleToFaction(target, unit.faction)
        ) {
          unit.interceptTargetId = null;
          unit.state = unit.pathIndex < unit.path.length ? 'moving' : 'idle';
          continue;
        }

        // Im Kampf pausiert Repathing
        if (unit.combatState === 'fighting') continue;

        if (unit.nextRepathAtTick === 0) {
          unit.nextRepathAtTick = tick + CAMPAIGN_CONFIG.PURSUIT_REPATH_TICKS;
        } else if (tick >= unit.nextRepathAtTick) {
          const targetMoved =
            target.currentTile.col !== unit.lastTargetCol ||
            target.currentTile.row !== unit.lastTargetRow;
          if (targetMoved || unit.path.length === 0) {
            this._unitsModule.issueInterceptOrder(
              unit.id,
              target.currentTile.col,
              target.currentTile.row,
              target.id
            );
          }
          unit.nextRepathAtTick = tick + CAMPAIGN_CONFIG.PURSUIT_REPATH_TICKS;
        }
        continue;
      }

      // 2) Automatisches Patrouillen-Abfangen (nur römische Flottillen mit aktiver patrolZone)
      if (unit.domain !== 'sea' || unit.type !== 'fleet') continue;

      if (unit.state === 'patrolling' && unit.patrolZone) {
        let targetEnemy = null;
        for (let j = 0; j < count; j++) {
          const other = units[j];
          if (!areHostile('rome', other.faction) || other.domain !== 'sea' || !other.alive) continue;
          if (isTileInPatrolZone(unit, other.currentTile.col, other.currentTile.row)) {
            targetEnemy = other;
            break;
          }
        }

        if (targetEnemy) {
          this._unitsModule.issueInterceptOrder(
            unit.id,
            targetEnemy.currentTile.col,
            targetEnemy.currentTile.row,
            targetEnemy.id
          );
          unit.nextRepathAtTick = tick + CAMPAIGN_CONFIG.INTERCEPT_REPATH_TICKS;
        }
      } else if (unit.state === 'intercepting' && unit.patrolZone) {
        const target =
          unit.interceptTargetId !== null
            ? this._unitsModule.getUnitById(unit.interceptTargetId)
            : null;

        const targetLost =
          !target ||
          !target.alive ||
          !isNearPatrolZone(
            unit,
            target.currentTile.col,
            target.currentTile.row,
            CAMPAIGN_CONFIG.INTERCEPT_PURSUIT_BUFFER
          );

        if (targetLost) {
          this._unitsModule.resumePatrol(unit.id);
        } else if (unit.combatState !== 'fighting' && tick >= unit.nextRepathAtTick) {
          this._unitsModule.issueInterceptOrder(
            unit.id,
            target.currentTile.col,
            target.currentTile.row,
            target.id
          );
          unit.nextRepathAtTick = tick + CAMPAIGN_CONFIG.INTERCEPT_REPATH_TICKS;
        }
      }
    }
  }

  /** @param {number} tick */
  _updatePirateAI(tick) {
    const pirate = this.getActivePirate();
    if (!pirate || !pirate.alive || pirate.combatState === 'fighting') return;
    if (tick < pirate.nextRepathAtTick) return;

    const caravan = this.getActiveCaravan();
    if (caravan && caravan.alive) {
      this._unitsModule.issueMoveOrder(pirate.id, caravan.currentTile.col, caravan.currentTile.row);
      pirate.nextRepathAtTick = tick + CAMPAIGN_CONFIG.PIRATE_REPATH_TICKS;
      return;
    }

    const cove = this._mapGrid.getPoi('pirateCove');
    if (cove && (pirate.currentTile.col !== cove.col || pirate.currentTile.row !== cove.row)) {
      this._unitsModule.issueMoveOrder(pirate.id, cove.col, cove.row);
    }
    pirate.nextRepathAtTick = tick + CAMPAIGN_CONFIG.PIRATE_REPATH_TICKS;
  }

  /** @param {number} tick */
  _updateBarbarianAI(tick) {
    const barb = this.getActiveBarbarian();
    if (!barb || !barb.alive || barb.combatState === 'fighting') return;

    // Nähert sich eine römische Legion dem Trupp/Lager (<= 12 Tiles), stellt sich der Kriegstrupp dem Gefecht
    const units = this._unitsModule.getAllUnits();
    let nearestRomanLand = null;
    let nearestDistSq = 12 * 12;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.faction !== 'rome' || u.domain !== 'land' || !u.alive) continue;
      const dx = u.currPos.x - barb.currPos.x;
      const dy = u.currPos.y - barb.currPos.y;
      const dSq = dx * dx + dy * dy;
      if (dSq <= nearestDistSq) {
        nearestDistSq = dSq;
        nearestRomanLand = u;
      }
    }

    if (nearestRomanLand) {
      if (tick >= barb.nextRepathAtTick || barb.state === 'idle') {
        this._unitsModule.issueMoveOrder(
          barb.id,
          nearestRomanLand.currentTile.col,
          nearestRomanLand.currentTile.row
        );
        barb.nextRepathAtTick = tick + CAMPAIGN_CONFIG.INTERCEPT_REPATH_TICKS;
      }
      return;
    }

    if (tick < CAMPAIGN_CONFIG.BARBARIAN_ADVANCE_START_TICK) return;
    if (tick < barb.nextRepathAtTick) return;

    const rome = this._mapGrid.getPoi('rome');
    if (rome && (barb.currentTile.col !== rome.col || barb.currentTile.row !== rome.row)) {
      this._unitsModule.issueMoveOrder(barb.id, rome.col, rome.row);
    }
    barb.nextRepathAtTick = tick + CAMPAIGN_CONFIG.BARBARIAN_REPATH_TICKS;
  }

  /**
   * Deterministisches Gefechtssystem (Land & See, gleiche Domain, Distanz <= 1.6 Tiles).
   * Simultane Schadensverrechnung alle 5 Basis-Ticks via Mulberry32-PRNG.
   * @param {number} tick
   */
  _updateCombat(tick) {
    const units = this._unitsModule.getAllUnits();
    const count = units.length;

    // 1) Kampf-Status frisch bestimmen (zero-GC)
    for (let i = 0; i < count; i++) {
      units[i].combatState = 'none';
    }

    const rangeSq = CAMPAIGN_CONFIG.COMBAT_RANGE_SQ;
    const defeated = this._defeatedIds;
    defeated.length = 0;

    for (let i = 0; i < count; i++) {
      const a = units[i];
      if (!a.alive) continue;

      for (let j = i + 1; j < count; j++) {
        const b = units[j];
        if (!b.alive) continue;
        if (a.domain !== b.domain) continue;
        if (!areHostile(a.faction, b.faction)) continue;

        const dx = a.currPos.x - b.currPos.x;
        const dy = a.currPos.y - b.currPos.y;
        if (dx * dx + dy * dy > rangeSq) continue;

        // Beide sind im Gefecht
        a.combatState = 'fighting';
        b.combatState = 'fighting';

        // Gemeinsamer 5-Tick-Kampfrhythmus (Integer-Ziel-Tick)
        if (a.nextCombatAtTick === 0) {
          a.nextCombatAtTick = tick + CAMPAIGN_CONFIG.COMBAT_INTERVAL_TICKS;
        }
        if (b.nextCombatAtTick === 0) {
          b.nextCombatAtTick = tick + CAMPAIGN_CONFIG.COMBAT_INTERVAL_TICKS;
        }

        if (tick >= a.nextCombatAtTick || tick >= b.nextCombatAtTick) {
          // Simultane Schadensberechnung (kein First-Strike-Bias durch Einheiten-ID!)
          const romeFaction = this._gameState.factions.rome;
          const bonusA = getUnitHeroBonuses(this._gameState, a);
          const bonusB = getUnitHeroBonuses(this._gameState, b);
          const atkA = getEffectiveAttack(a, a.faction === 'rome' ? romeFaction : null) * bonusA.attackMult;
          const atkB = getEffectiveAttack(b, b.faction === 'rome' ? romeFaction : null) * bonusB.attackMult;
          const dmgAtoB =
            atkA > 0 ? Math.round(atkA * (0.85 + 0.3 * this._prng.nextFloat()) * bonusB.damageTakenMult) : 0;
          const dmgBtoA =
            atkB > 0 ? Math.round(atkB * (0.85 + 0.3 * this._prng.nextFloat()) * bonusA.damageTakenMult) : 0;

          b.hp = Math.max(0, b.hp - dmgAtoB);
          a.hp = Math.max(0, a.hp - dmgBtoA);

          const nextTick = tick + CAMPAIGN_CONFIG.COMBAT_INTERVAL_TICKS;
          a.nextCombatAtTick = nextTick;
          b.nextCombatAtTick = nextTick;

          if (a.hp <= 0) {
            a.alive = false;
            defeated.push(a.id);
          }
          if (b.hp <= 0) {
            b.alive = false;
            defeated.push(b.id);
          }
        }
      }
    }

    // 1b) Städte- & Lager-Belagerung (römische Landeinheiten gegen feindliche Garnisonen
    //     sowie feindliche Landeinheiten gegen unbewachte besetzte römische Städte)
    this._updateSiegeCombat(tick, units, defeated);

    // Einheiten außerhalb von Gefechten setzen ihren Kampf-Ziel-Tick zurück
    for (let i = 0; i < count; i++) {
      if (units[i].combatState === 'none') {
        units[i].nextCombatAtTick = 0;
      }
    }

    // 2) Besiegte Einheiten verbuchen, entfernen & Respawns planen
    for (let d = 0; d < defeated.length; d++) {
      const deadId = defeated[d];
      const dead = this._unitsModule.getUnitById(deadId);
      if (!dead) continue;
      this._handleUnitDefeated(dead, tick);
    }

    // 3) Falls durch Tod ein Gegner frei wurde, combatState sofort bereinigen
    if (defeated.length > 0) {
      const remaining = this._unitsModule.getAllUnits();
      const cities = typeof this._mapGrid.getAllCities === 'function' ? this._mapGrid.getAllCities() : null;
      for (let i = 0; i < remaining.length; i++) {
        const u = remaining[i];
        if (u.combatState !== 'fighting') continue;
        let stillEngaged = false;
        for (let j = 0; j < remaining.length; j++) {
          if (i === j) continue;
          const other = remaining[j];
          if (!other.alive || other.domain !== u.domain || !areHostile(u.faction, other.faction)) {
            continue;
          }
          const dx = u.currPos.x - other.currPos.x;
          const dy = u.currPos.y - other.currPos.y;
          if (dx * dx + dy * dy <= rangeSq) {
            stillEngaged = true;
            break;
          }
        }
        if (!stillEngaged && cities && u.domain === 'land' && !u.isEmbarked) {
          for (let c = 0; c < cities.length; c++) {
            const city = cities[c];
            if (city.razed || city.garrisonHp <= 0) continue;
            const hostileCity =
              (u.faction === 'rome' && city.faction !== 'rome') ||
              (areHostile('rome', u.faction) && city.faction === 'rome' && city.occupied);
            if (!hostileCity) continue;
            const dx = u.currPos.x - city.col;
            const dy = u.currPos.y - city.row;
            if (dx * dx + dy * dy <= rangeSq) {
              stillEngaged = true;
              break;
            }
          }
        }
        if (!stillEngaged) {
          u.combatState = 'none';
          u.nextCombatAtTick = 0;
          // Falls Abfangziel gerade besiegt wurde -> zurück in Patrouille oder sauber auf 'idle'
          if (
            u.state === 'intercepting' &&
            (u.interceptTargetId === null || !this._unitsModule.getUnitById(u.interceptTargetId))
          ) {
            if (u.patrolZone) {
              this._unitsModule.resumePatrol(u.id);
            } else {
              u.interceptTargetId = null;
              u.path.length = 0;
              u.pathIndex = 0;
              u.state = 'idle';
            }
          }
        }
      }
    }
  }

  /**
   * @param {import('../units/unitTypes.js').UnitEntity} unit
   * @param {number} tick
   */
  _handleUnitDefeated(unit, tick) {
    const rome = this._gameState.factions.rome;
    let respawnedImmediately = false;

    if (unit.type === 'fleet' || unit.type === 'legion') {
      // Verlust einer römischen Haupt-Einheit verbuchen
      rome.stats.romanUnitsLost += 1;
      rome.senate = clamp(
        rome.senate - CAMPAIGN_CONFIG.ROMAN_UNIT_LOST_SENATE_PENALTY,
        CAMPAIGN_CONFIG.POLITICAL_MIN,
        CAMPAIGN_CONFIG.POLITICAL_MAX
      );
      rome.people = clamp(
        rome.people - CAMPAIGN_CONFIG.ROMAN_UNIT_LOST_PEOPLE_PENALTY,
        CAMPAIGN_CONFIG.POLITICAL_MIN,
        CAMPAIGN_CONFIG.POLITICAL_MAX
      );

      // Identität, Loyalität, Schiffsklasse & Flottillengröße sichern bevor alle Befehle geleert werden
      const savedSpec = {
        id: unit.id,
        name: unit.name,
        faction: unit.faction,
        allegiance: unit.allegiance || 'senate',
        type: /** @type {'legion' | 'fleet'} */ (unit.type),
        shipClass: unit.shipClass,
        shipCount: unit.shipCount,
      };

      // Alle aktiven Befehle & Zonen sofort löschen
      unit.combatState = 'none';
      unit.path.length = 0;
      unit.pathIndex = 0;
      unit.patrolZone = null;
      unit.patrolRoute = null;
      unit.interceptTargetId = null;
      unit.state = 'idle';

      // Sauber aus der Einheitenliste entfernen (löst 'units:removed' aus -> 3D-Dispose, Fog-Dirty & Platzierungs-Reset)
      this._unitsModule.removeUnit(unit.id);

      const respawnDelay =
        savedSpec.type === 'fleet'
          ? CAMPAIGN_CONFIG.ROMAN_FLEET_RESPAWN_TICKS
          : CAMPAIGN_CONFIG.ROMAN_LEGION_RESPAWN_TICKS;

      if (respawnDelay <= 0) {
        this._spawnRomanReplacement(savedSpec);
        respawnedImmediately = true;
      } else {
        this.respawns.romanQueue.push({
          readyAtTick: tick + respawnDelay,
          spec: savedSpec,
        });
      }

      this._gameState.pushLog(
        'system',
        savedSpec.type === 'fleet' ? `${savedSpec.name} versenkt` : `${savedSpec.name} besiegt`,
        `Senat -${CAMPAIGN_CONFIG.ROMAN_UNIT_LOST_SENATE_PENALTY}, Volk -${CAMPAIGN_CONFIG.ROMAN_UNIT_LOST_PEOPLE_PENALTY}`
      );

      this._eventBus.emit('campaign:unitDefeated', {
        unitId: savedSpec.id,
        name: savedSpec.name,
        type: savedSpec.type,
        faction: savedSpec.faction,
        shipClass: savedSpec.shipClass,
        shipCount: savedSpec.shipCount,
        respawnedImmediately,
        tick,
      });
      return;
    }

    if (unit.type === 'pirate') {
      rome.stats.piratesDefeated += 1;
      const victor = this._findRomanVictorNear(unit);
      const impulse = applyBattleVictoryPeopleImpulse(this._gameState, {
        enemyMaxHp: unit.maxHp,
        victorUnit: victor,
        currentTick: tick,
        factionId: 'rome',
      });
      const politics = ensureCuriaPolitics(rome);
      if (politics) {
        politics.treasury += CURIA_CONFIG.PIRATE_DEFEAT_TREASURY;
        politics.factions.militarists = clamp(politics.factions.militarists + 6, 0, 100);
        syncSenateFromCuria(rome);
      } else {
        rome.senate = clamp(
          rome.senate + CAMPAIGN_CONFIG.PIRATE_DEFEAT_SENATE,
          CAMPAIGN_CONFIG.POLITICAL_MIN,
          CAMPAIGN_CONFIG.POLITICAL_MAX
        );
      }
      this._activePirateId = null;
      this.respawns.pirateReadyAtTick = tick + CAMPAIGN_CONFIG.PIRATE_RESPAWN_TICKS;
      this._gameState.pushLog(
        'system',
        'Piraten versenkt',
        `Volk +${impulse.peopleGain.toFixed(1)}, Kasse +${CURIA_CONFIG.PIRATE_DEFEAT_TREASURY} Gold`
      );
    } else if (unit.type === 'caravan') {
      rome.stats.caravansLost += 1;
      rome.people = clamp(
        round2(rome.people - CAMPAIGN_CONFIG.CARAVAN_LOST_PEOPLE_PENALTY),
        CAMPAIGN_CONFIG.POLITICAL_MIN,
        CAMPAIGN_CONFIG.POLITICAL_MAX
      );
      const politics = ensureCuriaPolitics(rome);
      if (politics) {
        politics.factions.populares = clamp(politics.factions.populares - 6, 0, 100);
        syncSenateFromCuria(rome);
      }
      this._activeCaravanId = null;
      this.respawns.caravanReadyAtTick = tick + CAMPAIGN_CONFIG.CARAVAN_LOST_RESPAWN_TICKS;
      this._gameState.pushLog('system', 'Karawane versenkt', `Volk -${CAMPAIGN_CONFIG.CARAVAN_LOST_PEOPLE_PENALTY}`);
    } else if (unit.type === 'barbarian') {
      rome.stats.barbariansDefeated += 1;
      const victor = this._findRomanVictorNear(unit);
      const impulse = applyBattleVictoryPeopleImpulse(this._gameState, {
        enemyMaxHp: unit.maxHp,
        victorUnit: victor,
        currentTick: tick,
        factionId: 'rome',
      });
      const politics = ensureCuriaPolitics(rome);
      if (politics) {
        politics.treasury += CURIA_CONFIG.BARBARIAN_DEFEAT_TREASURY;
        politics.factions.militarists = clamp(politics.factions.militarists + 10, 0, 100);
        syncSenateFromCuria(rome);
      } else {
        rome.senate = clamp(
          rome.senate + CAMPAIGN_CONFIG.BARBARIAN_DEFEAT_SENATE,
          CAMPAIGN_CONFIG.POLITICAL_MIN,
          CAMPAIGN_CONFIG.POLITICAL_MAX
        );
      }
      if (this._activeBarbarianId === unit.id) {
        this._activeBarbarianId = null;
        this.respawns.barbarianReadyAtTick = tick + CAMPAIGN_CONFIG.BARBARIAN_RESPAWN_TICKS;
      }
      this._gameState.pushLog(
        'system',
        'Barbaren besiegt',
        `Volk +${impulse.peopleGain.toFixed(1)}, Militaristen +10, Kasse +${CURIA_CONFIG.BARBARIAN_DEFEAT_TREASURY} Gold`
      );
    } else if (unit.faction === 'carthage') {
      const carthageFaction = this._gameState.factions.carthage;
      if (carthageFaction && carthageFaction.stats) {
        if (unit.domain === 'sea') carthageFaction.stats.shipsLost += 1;
        else carthageFaction.stats.unitsLost += 1;
      }
      if (rome.stats && typeof rome.stats.carthageUnitsDefeated === 'number') {
        rome.stats.carthageUnitsDefeated += 1;
      }
      const victor = this._findRomanVictorNear(unit);
      const impulse = applyBattleVictoryPeopleImpulse(this._gameState, {
        enemyMaxHp: unit.maxHp,
        victorUnit: victor,
        currentTick: tick,
        factionId: 'rome',
      });
      const politics = ensureCuriaPolitics(rome);
      if (politics) {
        politics.treasury += CAMPAIGN_CONFIG.CARTHAGE_DEFEAT_TREASURY;
        politics.factions.militarists = clamp(politics.factions.militarists + 8, 0, 100);
        syncSenateFromCuria(rome);
      }
      this._gameState.pushLog(
        'system',
        `${unit.name} besiegt`,
        `Volk +${impulse.peopleGain.toFixed(1)}, Militaristen +8, Kasse +${CAMPAIGN_CONFIG.CARTHAGE_DEFEAT_TREASURY} Gold`
      );
    }

    this._unitsModule.removeUnit(unit.id);
    this._eventBus.emit('campaign:unitDefeated', {
      unitId: unit.id,
      name: unit.name,
      type: unit.type,
      faction: unit.faction,
      tick,
    });
  }

  /**
   * Sucht die nächste lebende römische Einheit am Gefechtsort (bevorzugt mit heroId für Phase-3-Heldenbonus).
   * @param {import('../units/unitTypes.js').UnitEntity} defeatedUnit
   */
  _findRomanVictorNear(defeatedUnit) {
    const units = this._unitsModule.getAllUnits();
    let best = null;
    let bestDistSq = Infinity;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!u.alive || u.faction !== 'rome' || u.type === 'caravan') continue;
      if (u.domain !== defeatedUnit.domain) continue;
      const dx = u.currPos.x - defeatedUnit.currPos.x;
      const dy = u.currPos.y - defeatedUnit.currPos.y;
      const dSq = dx * dx + dy * dy;
      if (dSq > 16) continue;
      if (best === null || (u.heroId && !best.heroId) || (Boolean(u.heroId) === Boolean(best.heroId) && dSq < bestDistSq)) {
        best = u;
        bestDistSq = dSq;
      }
    }
    return best;
  }

  /**
   * Prüft Zero-GC, ob eine lebende, ausgeschiffte römische Landeinheit nahe einer Stadt steht.
   * @param {any} city
   * @param {Array<import('../units/unitTypes.js').UnitEntity>} units
   * @param {number} radiusSq
   */
  _hasRomanLandGuardNear(city, units, radiusSq) {
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!u.alive || u.faction !== 'rome' || u.domain !== 'land' || u.isEmbarked) continue;
      const dx = u.currPos.x - city.col;
      const dy = u.currPos.y - city.row;
      if (dx * dx + dy * dy <= radiusSq) return true;
    }
    return false;
  }

  /**
   * Prüft Zero-GC, ob eine lebende, ausgeschiffte feindliche Landeinheit nahe einer Stadt steht.
   * @param {any} city
   * @param {Array<import('../units/unitTypes.js').UnitEntity>} units
   * @param {number} radiusSq
   */
  _hasHostileLandThreatNear(city, units, radiusSq) {
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!u.alive || u.domain !== 'land' || u.isEmbarked || !areHostile('rome', u.faction)) continue;
      const dx = u.currPos.x - city.col;
      const dy = u.currPos.y - city.row;
      if (dx * dx + dy * dy <= radiusSq) return true;
    }
    return false;
  }

  /**
   * Aktualisiert Fraktionsbesitz einer Stadt inkl. verknüpftem Seehafen, gameState.factions
   * und statischer FogOfWar-Sichtquellen.
   * @param {any} city
   * @param {string} newFaction
   */
  _setCityOwnership(city, newFaction) {
    const oldFaction = city.faction;
    if (oldFaction === newFaction) return;

    const factions = this._gameState.factions;
    if (oldFaction && factions[oldFaction] && Array.isArray(factions[oldFaction].cities)) {
      const idx = factions[oldFaction].cities.indexOf(city.id);
      if (idx >= 0) factions[oldFaction].cities.splice(idx, 1);
    }
    if (newFaction && factions[newFaction] && Array.isArray(factions[newFaction].cities)) {
      if (!factions[newFaction].cities.includes(city.id)) {
        factions[newFaction].cities.push(city.id);
      }
    }

    city.faction = newFaction;

    if (city.portId && typeof this._mapGrid.getPort === 'function') {
      const port = this._mapGrid.getPort(city.portId);
      if (port) {
        if (oldFaction && factions[oldFaction] && Array.isArray(factions[oldFaction].ports)) {
          const pIdx = factions[oldFaction].ports.indexOf(port.id);
          if (pIdx >= 0) factions[oldFaction].ports.splice(pIdx, 1);
        }
        if (newFaction && factions[newFaction] && Array.isArray(factions[newFaction].ports)) {
          if (!factions[newFaction].ports.includes(port.id)) {
            factions[newFaction].ports.push(port.id);
          }
        }
        port.faction = newFaction;
      }
    }

    if (this._fogOfWar) {
      if (oldFaction && typeof this._fogOfWar.removeStaticVisionSource === 'function') {
        this._fogOfWar.removeStaticVisionSource(oldFaction, city.id);
      }
      if (
        newFaction &&
        newFaction !== 'neutral' &&
        typeof this._fogOfWar.addStaticVisionSource === 'function'
      ) {
        this._fogOfWar.addStaticVisionSource(newFaction, {
          id: city.id,
          col: city.col,
          row: city.row,
          visionRadius: city.type === 'capital' ? 8 : 5,
        });
      }
    }
  }

  /**
   * Deterministische Städte- & Lager-Belagerung im Basis-Tick (Zero-GC):
   * - Römische Landeinheiten direkt an einem feindlichen Ziel (dist <= 1.6) bekämpfen die Garnison.
   * - Feindliche Landeinheiten direkt an einer unbewachten besetzten römischen Stadt erobern/plündern sie.
   * @param {number} tick
   * @param {Array<import('../units/unitTypes.js').UnitEntity>} units
   * @param {number[]} defeated
   */
  _updateSiegeCombat(tick, units, defeated) {
    if (typeof this._mapGrid.getAllCities !== 'function') return;

    const cities = this._mapGrid.getAllCities();
    const cityCount = cities.length;
    const unitCount = units.length;
    const rangeSq = CAMPAIGN_CONFIG.COMBAT_RANGE_SQ;
    const attackers = this._siegeAttackers;
    const romeFaction = this._gameState.factions.rome;

    // 1) Veraltete ATTACK_TARGET-Befehle bereinigen (falls Ziel bereits geräumt/eingenommen wurde)
    for (let i = 0; i < unitCount; i++) {
      const u = units[i];
      if (!u.alive || !u.targetId) continue;
      const target = this._mapGrid.getCity(u.targetId);
      if (!target || target.razed || target.faction === u.faction) {
        u.targetId = null;
        u.conquestMode = null;
        if (u.state === 'moving') {
          u.path.length = 0;
          u.pathIndex = 0;
          u.state = 'idle';
        }
      }
    }

    // 2) Alle Städte & Lager auf Belagerung prüfen
    for (let c = 0; c < cityCount; c++) {
      const city = cities[c];
      if (city.razed || city.garrisonHp <= 0) {
        city.nextCombatAtTick = 0;
        continue;
      }

      // Fall A: Römische Landeinheiten greifen feindliche Stadt/Lager an
      if (city.faction !== 'rome') {
        attackers.length = 0;
        for (let i = 0; i < unitCount; i++) {
          const u = units[i];
          if (!u.alive || u.faction !== 'rome' || u.domain !== 'land' || u.isEmbarked) continue;
          if (u.combatState === 'fighting') continue;
          const dx = u.currPos.x - city.col;
          const dy = u.currPos.y - city.row;
          if (dx * dx + dy * dy <= rangeSq) {
            attackers.push(u);
          }
        }

        if (attackers.length === 0) {
          city.nextCombatAtTick = 0;
          continue;
        }

        if (city.nextCombatAtTick === 0) {
          city.nextCombatAtTick = tick + CAMPAIGN_CONFIG.COMBAT_INTERVAL_TICKS;
        }
        for (let k = 0; k < attackers.length; k++) {
          attackers[k].combatState = 'fighting';
          if (attackers[k].nextCombatAtTick === 0) {
            attackers[k].nextCombatAtTick = city.nextCombatAtTick;
          }
        }

        if (tick >= city.nextCombatAtTick) {
          let totalDmgToGarrison = 0;
          for (let k = 0; k < attackers.length; k++) {
            const heroBonus = getUnitHeroBonuses(this._gameState, attackers[k]);
            const atk = getEffectiveAttack(attackers[k], romeFaction) * heroBonus.attackMult;
            if (atk > 0) {
              totalDmgToGarrison += Math.round(atk * (0.85 + 0.3 * this._prng.nextFloat()));
            }
          }

          const rawDefDmg =
            city.defenseAttack > 0
              ? Math.round(city.defenseAttack * (0.85 + 0.3 * this._prng.nextFloat()))
              : 0;
          const perAttackerDmg =
            rawDefDmg > 0 ? Math.max(1, Math.round(rawDefDmg / attackers.length)) : 0;

          // Simultane Schadensverrechnung
          city.garrisonHp = Math.max(0, city.garrisonHp - totalDmgToGarrison);
          for (let k = 0; k < attackers.length; k++) {
            const a = attackers[k];
            const defBonus = getUnitHeroBonuses(this._gameState, a);
            const takenDmg = perAttackerDmg > 0 ? Math.round(perAttackerDmg * defBonus.damageTakenMult) : 0;
            a.hp = Math.max(0, a.hp - takenDmg);
            if (a.hp <= 0) {
              a.alive = false;
              defeated.push(a.id);
            }
          }

          const nextTick = tick + CAMPAIGN_CONFIG.COMBAT_INTERVAL_TICKS;
          city.nextCombatAtTick = nextTick;
          for (let k = 0; k < attackers.length; k++) {
            attackers[k].nextCombatAtTick = nextTick;
          }

          if (city.garrisonHp <= 0) {
            /** @type {'raze' | 'occupy'} */
            let chosenMode = city.type === 'camp' ? 'raze' : 'occupy';
            let victorUnit = null;
            for (let k = 0; k < attackers.length; k++) {
              const a = attackers[k];
              if (a.targetId === city.id && (a.conquestMode === 'raze' || a.conquestMode === 'occupy')) {
                chosenMode = a.conquestMode;
              }
              if (a.alive && (victorUnit === null || (a.heroId && !victorUnit.heroId))) {
                victorUnit = a;
              }
            }

            this._resolveCityConquest(city, chosenMode, tick, victorUnit);
            city.nextCombatAtTick = 0;

            for (let k = 0; k < attackers.length; k++) {
              const a = attackers[k];
              if (a.alive) {
                a.combatState = 'none';
                a.nextCombatAtTick = 0;
              }
              if (a.targetId === city.id) {
                a.targetId = null;
                a.conquestMode = null;
                a.path.length = 0;
                a.pathIndex = 0;
                a.state = 'idle';
              }
            }
          }
        }
        continue;
      }

      // Fall B: Schutzpflicht — feindliche Landtrupps greifen unbewachte besetzte römische Stadt an
      if (city.faction === 'rome' && city.occupied) {
        attackers.length = 0;
        for (let i = 0; i < unitCount; i++) {
          const u = units[i];
          if (!u.alive || u.domain !== 'land' || u.isEmbarked || !areHostile('rome', u.faction)) continue;
          if (u.combatState === 'fighting') continue;
          const dx = u.currPos.x - city.col;
          const dy = u.currPos.y - city.row;
          if (dx * dx + dy * dy <= rangeSq) {
            attackers.push(u);
          }
        }

        if (attackers.length === 0) {
          city.nextCombatAtTick = 0;
          continue;
        }

        if (city.nextCombatAtTick === 0) {
          city.nextCombatAtTick = tick + CAMPAIGN_CONFIG.COMBAT_INTERVAL_TICKS;
        }
        for (let k = 0; k < attackers.length; k++) {
          attackers[k].combatState = 'fighting';
          if (attackers[k].nextCombatAtTick === 0) {
            attackers[k].nextCombatAtTick = city.nextCombatAtTick;
          }
        }

        if (tick >= city.nextCombatAtTick) {
          let totalDmgToGarrison = 0;
          for (let k = 0; k < attackers.length; k++) {
            const atk = getEffectiveAttack(attackers[k], null);
            if (atk > 0) {
              totalDmgToGarrison += Math.round(atk * (0.85 + 0.3 * this._prng.nextFloat()));
            }
          }

          const rawDefDmg =
            city.defenseAttack > 0
              ? Math.round(city.defenseAttack * 0.6 * (0.85 + 0.3 * this._prng.nextFloat()))
              : 0;
          const perAttackerDmg =
            rawDefDmg > 0 ? Math.max(1, Math.round(rawDefDmg / attackers.length)) : 0;

          city.garrisonHp = Math.max(0, city.garrisonHp - totalDmgToGarrison);
          for (let k = 0; k < attackers.length; k++) {
            const a = attackers[k];
            a.hp = Math.max(0, a.hp - perAttackerDmg);
            if (a.hp <= 0) {
              a.alive = false;
              defeated.push(a.id);
            }
          }

          const nextTick = tick + CAMPAIGN_CONFIG.COMBAT_INTERVAL_TICKS;
          city.nextCombatAtTick = nextTick;
          for (let k = 0; k < attackers.length; k++) {
            attackers[k].nextCombatAtTick = nextTick;
          }

          if (city.garrisonHp <= 0) {
            const leadAttacker = attackers[0];
            this._resolveHostileCityCapture(city, leadAttacker, tick);
            city.nextCombatAtTick = 0;
            for (let k = 0; k < attackers.length; k++) {
              const a = attackers[k];
              if (a.alive) {
                a.combatState = 'none';
                a.nextCombatAtTick = 0;
              }
            }
          }
        }
      }
    }
  }

  /**
   * Wertet einen römischen Sieg über die Garnison (garrisonHp <= 0) aus:
   * - mode === 'raze': Hohe Einmal-Beute, Militaristen steigen, Lager -> Respawn-Cooldown / Stadt -> razed: true.
   * - mode === 'occupy': Stadt wechselt zu 'rome', kleine Beute, tägliche Steuern & Besatzungspflichten (loyalty: 40).
   * @param {any} city
   * @param {'raze' | 'occupy'} mode
   * @param {number} tick
   * @param {any} [victorUnit=null]
   */
  _resolveCityConquest(city, mode, tick, victorUnit = null) {
    const rome = this._gameState.factions.rome;
    if (!rome) return;
    const politics = ensureCuriaPolitics(rome);
    const previousFaction = city.faction;

    // Schlacht- & Helden-Impuls für eroberte oder geräumte feindliche Garnison
    applyBattleVictoryPeopleImpulse(this._gameState, {
      enemyMaxHp: city.maxGarrisonHp || 120,
      victorUnit,
      currentTick: tick,
      factionId: 'rome',
    });

    if (mode === 'raze') {
      const loot = city.razeLoot || 80;
      const milDelta = city.razeMilitaristsDelta || 8;
      if (politics) {
        politics.treasury += loot;
        politics.factions.militarists = clamp(politics.factions.militarists + milDelta, 0, 100);
        syncSenateFromCuria(rome);
        this._eventBus.emit('politics:curiaUpdated', { factionId: 'rome' });
      }

      city.garrisonHp = 0;
      city.razed = true;
      city.occupied = false;
      city.loyalty = 0;
      city.revoltRiskDays = 0;
      city.nextCombatAtTick = 0;

      if (city.type === 'camp') {
        city.respawnReadyAtTick = tick + CAMPAIGN_CONFIG.CAMP_RESPAWN_TICKS;
        if (city.id === 'barbarianCamp' && this.respawns.barbarianReadyAtTick >= 0) {
          this.respawns.barbarianReadyAtTick = Math.max(
            this.respawns.barbarianReadyAtTick,
            city.respawnReadyAtTick
          );
        }
        if (rome.stats) {
          rome.stats.campsCleared = (rome.stats.campsCleared || 0) + 1;
        }
      } else {
        city.respawnReadyAtTick = -1;
        if (rome.stats) {
          rome.stats.citiesRazed = (rome.stats.citiesRazed || 0) + 1;
        }
      }

      this._setCityOwnership(city, 'neutral');
      checkHeroUnlockMilestones(this._gameState, this._mapGrid, tick, this._eventBus);
      this._gameState.pushLog(
        'system',
        `${city.name} zerstört`,
        `Beute +${loot} Gold, Militaristen +${milDelta}`
      );
      this._eventBus.emit('campaign:targetRazed', {
        targetId: city.id,
        name: city.name,
        targetType: city.type,
        previousFaction,
        faction: 'rome',
        loot,
        militaristsDelta: milDelta,
        respawnReadyAtTick: city.respawnReadyAtTick,
        tick,
      });
      return;
    }

    // mode === 'occupy'
    const loot = city.occupyLoot || 25;
    const milDelta = city.occupyMilitaristsDelta || 3;
    if (politics) {
      politics.treasury += loot;
      politics.factions.militarists = clamp(politics.factions.militarists + milDelta, 0, 100);
      syncSenateFromCuria(rome);
      this._eventBus.emit('politics:curiaUpdated', { factionId: 'rome' });
    }

    city.razed = false;
    city.occupied = true;
    city.respawnReadyAtTick = -1;
    city.loyalty = CAMPAIGN_CONFIG.OCCUPY_INITIAL_LOYALTY;
    city.garrisonHp = Math.max(20, Math.round(city.maxGarrisonHp * CAMPAIGN_CONFIG.OCCUPY_GARRISON_RATIO));
    city.revoltRiskDays = 0;
    city.nextCombatAtTick = 0;

    this._setCityOwnership(city, 'rome');
    checkHeroUnlockMilestones(this._gameState, this._mapGrid, tick, this._eventBus);

    if (rome.stats) {
      rome.stats.citiesOccupied = (rome.stats.citiesOccupied || 0) + 1;
    }

    this._gameState.pushLog(
      'system',
      `${city.name} eingenommen`,
      `Beute +${loot} Gold, Steuern +${city.taxIncomePerDay}/Tag, Loyalität ${city.loyalty}%`
    );
    this._eventBus.emit('campaign:targetOccupied', {
      targetId: city.id,
      name: city.name,
      targetType: city.type,
      previousFaction,
      faction: 'rome',
      loot,
      taxIncomePerDay: city.taxIncomePerDay,
      upkeepGrainPerDay: city.upkeepGrainPerDay,
      upkeepGoldPerDay: city.upkeepGoldPerDay,
      loyalty: city.loyalty,
      tick,
    });
  }

  /**
   * Wertet Rückeroberung oder Plünderung einer unbewachten römisch besetzten Stadt durch Feinde aus.
   * @param {any} city
   * @param {import('../units/unitTypes.js').UnitEntity} attacker
   * @param {number} tick
   */
  _resolveHostileCityCapture(city, attacker, tick) {
    const rome = this._gameState.factions.rome;
    const politics = rome ? ensureCuriaPolitics(rome) : null;
    if (rome) {
      rome.people = clamp(rome.people - 4, CAMPAIGN_CONFIG.POLITICAL_MIN, CAMPAIGN_CONFIG.POLITICAL_MAX);
      if (rome.stats) {
        rome.stats.citiesLost = (rome.stats.citiesLost || 0) + 1;
      }
    }

    if (attacker.faction === city.initialFaction) {
      city.occupied = false;
      city.razed = false;
      city.garrisonHp = Math.max(20, Math.round(city.maxGarrisonHp * CAMPAIGN_CONFIG.RECAPTURE_GARRISON_RATIO));
      city.loyalty = 60;
      city.revoltRiskDays = 0;
      city.respawnReadyAtTick = -1;
      this._setCityOwnership(city, attacker.faction);

      this._gameState.pushLog(
        'system',
        `${city.name} verloren`,
        `Von ${attacker.name} zurückerobert (unbewacht)`
      );
      this._eventBus.emit('campaign:cityRecaptured', {
        targetId: city.id,
        name: city.name,
        capturedBy: attacker.faction,
        attackerUnitId: attacker.id,
        tick,
      });
      return;
    }

    // Fremde Plünderer (z. B. Barbaren plündern unbewachte punische Stadt)
    let plunderedGold = 0;
    if (politics) {
      plunderedGold = Math.min(politics.treasury, CAMPAIGN_CONFIG.PLUNDER_TREASURY_LOSS);
      politics.treasury = Math.max(0, politics.treasury - plunderedGold);
      syncSenateFromCuria(rome);
      this._eventBus.emit('politics:curiaUpdated', { factionId: 'rome' });
    }

    city.occupied = false;
    city.razed = true;
    city.garrisonHp = 0;
    city.loyalty = 0;
    city.revoltRiskDays = 0;
    city.respawnReadyAtTick = city.type === 'camp' ? tick + CAMPAIGN_CONFIG.CAMP_RESPAWN_TICKS : -1;
    this._setCityOwnership(city, 'neutral');

    this._gameState.pushLog(
      'system',
      `${city.name} geplündert`,
      `${attacker.name} plündert die unbewachte Stadt (-${plunderedGold} Gold)`
    );
    this._eventBus.emit('campaign:cityPlundered', {
      targetId: city.id,
      name: city.name,
      plunderedBy: attacker.faction,
      plunderedGold,
      tick,
    });
  }

  /**
   * Tages-Tick-Pflichten & Erträge für alle von Rom besetzten Städte und Stützpunkte:
   * - Steuereinnahmen (+taxIncomePerDay) & Garnisons-Sold (-upkeepGoldPerDay)
   * - Versorgung (-upkeepGrainPerDay)
   * - Ordnung & Loyalität (0..100; bei < 20 Aufstandsgefahr / Rückfall)
   * @param {any} rome
   * @param {any} politics
   * @param {Array<import('../units/unitTypes.js').UnitEntity>} units
   * @returns {boolean} true wenn Curia/Treasury geändert wurde
   */
  _updateOccupiedCitiesDaily(rome, politics, units) {
    if (typeof this._mapGrid.getAllCities !== 'function') return false;
    const cities = this._mapGrid.getAllCities();
    let changed = false;

    for (let i = 0; i < cities.length; i++) {
      const city = cities[i];
      if (city.faction !== 'rome' || !city.occupied || city.razed) continue;

      // a) Tägliche Steuereinnahmen (+15% bei Optimaten-Ausrichtung, +25% bei Wirtschaft Stufe 3) & Garnisons-Sold
      if (politics) {
        const rawTax = city.taxIncomePerDay || 0;
        const stanceMult =
          politics.stance === 'optimates' ? CURIA_CONFIG.OPTIMATES_TAX_BONUS_MULT : 1;
        const researchTaxMult = getResearchBonuses(this._gameState, 'rome').occupiedTaxMult;
        const effectiveTax = Math.round(rawTax * stanceMult * researchTaxMult);
        const netGold = effectiveTax - (city.upkeepGoldPerDay || 0);
        if (netGold !== 0) {
          politics.treasury = Math.max(0, politics.treasury + netGold);
          changed = true;
        }
      }

      // b) Tägliche Versorgung (Getreide-Unterhalt wird zentral über getRomeGrainEconomy im Tages-Tick abgezogen)

      // c) Ordnung & Loyalität
      const hasGrain = rome.grain > 0;
      const hasRomanGuard = this._hasRomanLandGuardNear(
        city,
        units,
        CAMPAIGN_CONFIG.OCCUPY_ORDER_RADIUS_SQ
      );
      const hasHostileThreat = this._hasHostileLandThreatNear(
        city,
        units,
        CAMPAIGN_CONFIG.OCCUPY_ORDER_RADIUS_SQ
      );
      const orderSecured =
        hasRomanGuard ||
        (city.loyalty >= CAMPAIGN_CONFIG.OCCUPY_PACIFIED_LOYALTY &&
          !hasHostileThreat &&
          rome.people >= 30);

      if (!hasGrain) {
        city.loyalty = clamp(city.loyalty - CAMPAIGN_CONFIG.OCCUPY_LOYALTY_LOSS_STARVATION, 0, 100);
      } else if (hasHostileThreat && !hasRomanGuard) {
        city.loyalty = clamp(city.loyalty - CAMPAIGN_CONFIG.OCCUPY_LOYALTY_LOSS_THREATENED, 0, 100);
      } else if (orderSecured) {
        const gain = hasRomanGuard
          ? CAMPAIGN_CONFIG.OCCUPY_LOYALTY_GAIN_GUARDED
          : CAMPAIGN_CONFIG.OCCUPY_LOYALTY_GAIN_PACIFIED;
        city.loyalty = clamp(city.loyalty + gain, 0, 100);
        city.revoltRiskDays = 0;
        if (city.nextCombatAtTick === 0 && city.garrisonHp < city.maxGarrisonHp) {
          city.garrisonHp = Math.min(
            city.maxGarrisonHp,
            city.garrisonHp + CAMPAIGN_CONFIG.OCCUPY_DAILY_GARRISON_REPAIR
          );
        }
      } else {
        city.loyalty = clamp(city.loyalty - CAMPAIGN_CONFIG.OCCUPY_LOYALTY_LOSS_UNGUARDED, 0, 100);
      }

      // d) Aufstand / Rückfall bei Loyalität < 20
      if (city.loyalty < CAMPAIGN_CONFIG.OCCUPY_REVOLT_THRESHOLD) {
        city.revoltRiskDays += 1;
        this._eventBus.emit('campaign:cityUnrest', {
          targetId: city.id,
          name: city.name,
          loyalty: city.loyalty,
          revoltRiskDays: city.revoltRiskDays,
        });

        const revoltTriggered =
          city.loyalty <= 0 ||
          (!hasRomanGuard && city.revoltRiskDays >= CAMPAIGN_CONFIG.OCCUPY_REVOLT_GRACE_DAYS) ||
          (city.loyalty <= 10 && city.revoltRiskDays >= CAMPAIGN_CONFIG.OCCUPY_REVOLT_GRACE_DAYS + 1);

        if (revoltTriggered) {
          this._triggerCityRevolt(city, rome, politics);
          changed = true;
        }
      } else {
        city.revoltRiskDays = 0;
      }
    }

    return changed;
  }

  /**
   * Löst bei anhaltend niedriger Loyalität (< 20) den deterministischen Aufstand/Rückfall aus.
   * @param {any} city
   * @param {any} rome
   * @param {any} politics
   */
  _triggerCityRevolt(city, rome, politics) {
    const revertFaction =
      city.initialFaction && city.initialFaction !== 'rome' ? city.initialFaction : 'barbarians';
    city.occupied = false;
    city.razed = false;
    city.loyalty = 55;
    city.garrisonHp = Math.max(20, Math.round(city.maxGarrisonHp * CAMPAIGN_CONFIG.REVOLT_GARRISON_RATIO));
    city.revoltRiskDays = 0;
    city.nextCombatAtTick = 0;

    this._setCityOwnership(city, revertFaction);

    rome.people = clamp(rome.people - 4, CAMPAIGN_CONFIG.POLITICAL_MIN, CAMPAIGN_CONFIG.POLITICAL_MAX);
    if (politics) {
      politics.factions.optimates = clamp(politics.factions.optimates - 3, 0, 100);
    }
    if (rome.stats) {
      rome.stats.citiesLost = (rome.stats.citiesLost || 0) + 1;
    }

    this._gameState.pushLog(
      'system',
      `Aufstand in ${city.name}!`,
      `Die Stadt fällt an ${revertFaction} zurück`
    );
    this._eventBus.emit('campaign:cityRevolted', {
      targetId: city.id,
      name: city.name,
      previousFaction: 'rome',
      newFaction: revertFaction,
      tick: this._currentBaseTick,
    });
  }
}
