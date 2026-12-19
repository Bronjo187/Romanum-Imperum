// @ts-check

import { TIME_CONFIG } from '../time/timeConfig.js';
import { RECRUITMENT_CATALOG, SHIP_CLASSES } from '../units/unitTypes.js';
import { ensureCuriaPolitics } from './politicsModule.js';
import { getResearchBonuses } from './researchModule.js';

const ROMAN_LEGION_COGNOMINA = Object.freeze([
  'Augusta',
  'Gallica',
  'Macedonica',
  'Alaudae',
  'Ferrata',
  'Claudia',
  'Victrix',
  'Hispana',
  'Gemina',
  'Fretensis',
]);

/**
 * Konvertiert eine positive Ganzzahl deterministisch in römische Ziffern.
 * @param {number} num
 * @returns {string}
 */
function toRomanNumeral(num) {
  let n = Math.max(1, Math.floor(num));
  const pairs = [
    [1000, 'M'],
    [900, 'CM'],
    [500, 'D'],
    [400, 'CD'],
    [100, 'C'],
    [90, 'XC'],
    [50, 'L'],
    [40, 'XL'],
    [10, 'X'],
    [9, 'IX'],
    [5, 'V'],
    [4, 'IV'],
    [1, 'I'],
  ];
  let out = '';
  for (let i = 0; i < pairs.length; i++) {
    const val = /** @type {number} */ (pairs[i][0]);
    const sym = /** @type {string} */ (pairs[i][1]);
    while (n >= val) {
      out += sym;
      n -= val;
    }
  }
  return out;
}

/**
 * @typedef {object} RecruitmentOrder
 * @property {number} id
 * @property {string} faction
 * @property {string} itemId
 * @property {'transport' | 'fleet' | 'legion'} kind
 * @property {string} label
 * @property {import('../units/unitTypes.js').ShipClassKey | null} shipClass
 * @property {string | null} cityId
 * @property {string | null} portId
 * @property {string} locationName
 * @property {number} costGold
 * @property {number} durationDays
 * @property {number} startedAtBaseTick
 * @property {number} readyAtBaseTick
 */

/**
 * Modul für Einheiten-Aushebung & Werftbau (Schritt 7).
 *
 * Architektur-Garantien:
 * - Reine 2D-Logik ohne DOM/Three.js (vollständig in Node testbar).
 * - Deterministische Bauzeiten als ganzzahlige Ziel-Basis-Ticks (`readyAtBaseTick`).
 * - Transportschiffe ('transport') erhöhen ausschließlich den Fraktions-Fähren-Pool
 *   und spawnen NICHT als Karten-Entität.
 * - Kriegsschiffe ('liburna', 'trireme', 'quinquereme') spawnen an einem eigenen Seehafen.
 * - Land-Einheiten ('legion') spawnen an einer eigenen Stadt.
 */
export class RecruitmentModule {
  /**
   * @param {object} params
   * @param {import('../state/gameState.js').GameState} params.gameState
   * @param {import('../map/mapGrid.js').MapGrid} params.mapGrid
   * @param {import('../units/unitsModule.js').UnitsModule} params.unitsModule
   * @param {import('../core/eventBus.js').EventBus} params.eventBus
   */
  constructor({ gameState, mapGrid, unitsModule, eventBus }) {
    this._gameState = gameState;
    this._mapGrid = mapGrid;
    this._unitsModule = unitsModule;
    this._eventBus = eventBus;

    this._currentBaseTick = 0;
    this._nextOrderId = 1;
    this._nextLegionNum = 2;
    this._nextFleetNum = 2;

    this._eventBus.on('time:baseTick', (payload) => {
      const tick =
        payload && typeof payload.tick === 'number'
          ? payload.tick
          : this._currentBaseTick + 1;
      this._onBaseTick(tick);
    });
  }

  /**
   * @returns {number}
   */
  getCurrentBaseTick() {
    return this._currentBaseTick;
  }

  /**
   * Liefert verfügbare eigene Städte (ohne Feldlager) und eigene Seehäfen für die Aushebung.
   * @param {string} [factionId='rome']
   */
  getAvailableLocations(factionId = 'rome') {
    const cities = this._mapGrid
      .getCitiesByFaction(factionId)
      .filter((c) => c.type !== 'camp');
    const ports = this._mapGrid.getPortsByFaction(factionId);
    return { cities, ports };
  }

  /**
   * @param {string} [factionId='rome']
   * @returns {RecruitmentOrder[]}
   */
  getQueue(factionId = 'rome') {
    const faction = this._gameState.factions[factionId];
    if (!faction) return [];
    if (!Array.isArray(faction.recruitmentQueue)) {
      faction.recruitmentQueue = [];
    }
    return faction.recruitmentQueue;
  }

  /**
   * Fügt einen Bau- oder Aushebungsauftrag deterministisch zur Warteschlange hinzu.
   *
   * @param {object} params
   * @param {string} [params.faction='rome']
   * @param {string} params.itemId
   * @param {string | null} [params.cityId]
   * @param {string | null} [params.portId]
   */
  enqueueRecruitment({ faction = 'rome', itemId, cityId = null, portId = null }) {
    const factionObj = this._gameState.factions[faction];
    if (!factionObj) {
      return { ok: false, reason: 'invalid_faction' };
    }

    const item = RECRUITMENT_CATALOG[itemId];
    if (!item) {
      return { ok: false, reason: 'invalid_item' };
    }

    const locations = this.getAvailableLocations(faction);
    /** @type {string | null} */
    let resolvedCityId = null;
    /** @type {string | null} */
    let resolvedPortId = null;
    let locationName = '';

    if (item.kind === 'legion') {
      const chosenCity =
        (cityId ? this._mapGrid.getCity(cityId) : null) || locations.cities[0] || null;
      if (!chosenCity || chosenCity.faction !== faction) {
        return { ok: false, reason: 'invalid_city' };
      }
      resolvedCityId = chosenCity.id;
      locationName = chosenCity.name;
    } else {
      const chosenPort =
        (portId ? this._mapGrid.getPort(portId) : null) || locations.ports[0] || null;
      if (!chosenPort || chosenPort.faction !== faction) {
        return { ok: false, reason: 'invalid_port' };
      }
      resolvedPortId = chosenPort.id;
      locationName = chosenPort.name;
    }

    const researchBonuses = item.domain === 'sea' ? getResearchBonuses(this._gameState, faction) : null;
    const effectiveCostGold = researchBonuses
      ? Math.max(1, Math.round(item.costGold * researchBonuses.shipCostMult))
      : item.costGold;

    const politics = ensureCuriaPolitics(factionObj);
    if (!politics || politics.treasury < effectiveCostGold) {
      return {
        ok: false,
        reason: 'insufficient_gold',
        requiredGold: effectiveCostGold,
        treasury: politics ? politics.treasury : 0,
      };
    }

    politics.treasury = Math.max(0, Math.round(politics.treasury - effectiveCostGold));

    const queue = this.getQueue(faction);
    const baseTicks = item.buildDays * TIME_CONFIG.BASE_TICKS_PER_DAY;
    const durationTicks = researchBonuses
      ? Math.max(1, Math.round(baseTicks * researchBonuses.shipBuildTimeMult))
      : Math.max(1, Math.round(baseTicks));
    const startedAtBaseTick = this._currentBaseTick;
    const readyAtBaseTick = startedAtBaseTick + durationTicks;

    /** @type {RecruitmentOrder} */
    const order = {
      id: this._nextOrderId++,
      faction,
      itemId: item.id,
      kind: item.kind,
      label: item.label,
      shipClass: item.shipClass,
      cityId: resolvedCityId,
      portId: resolvedPortId,
      locationName,
      costGold: effectiveCostGold,
      durationDays: durationTicks / TIME_CONFIG.BASE_TICKS_PER_DAY,
      startedAtBaseTick,
      readyAtBaseTick,
    };

    queue.push(order);

    this._eventBus.emit('recruitment:queued', { faction, order, treasury: politics.treasury });
    this._eventBus.emit('politics:curiaUpdated', { factionId: faction, treasury: politics.treasury });

    return {
      ok: true,
      order,
      treasury: politics.treasury,
    };
  }

  /**
   * Bricht einen laufenden Bau-/Aushebungsauftrag ab und erstattet die vollen Goldkosten.
   *
   * @param {object} params
   * @param {string} [params.faction='rome']
   * @param {number} params.orderId
   */
  cancelRecruitment({ faction = 'rome', orderId }) {
    const factionObj = this._gameState.factions[faction];
    if (!factionObj) {
      return { ok: false, reason: 'invalid_faction' };
    }

    const queue = this.getQueue(faction);
    let idx = -1;
    for (let i = 0; i < queue.length; i++) {
      if (queue[i].id === orderId) {
        idx = i;
        break;
      }
    }
    if (idx < 0) {
      return { ok: false, reason: 'order_not_found' };
    }

    const [removed] = queue.splice(idx, 1);
    const politics = ensureCuriaPolitics(factionObj);
    if (politics) {
      politics.treasury = Math.round(politics.treasury + removed.costGold);
    }

    this._eventBus.emit('recruitment:cancelled', {
      faction,
      order: removed,
      treasury: politics ? politics.treasury : 0,
    });
    this._eventBus.emit('politics:curiaUpdated', {
      factionId: faction,
      treasury: politics ? politics.treasury : 0,
    });

    return {
      ok: true,
      order: removed,
      treasury: politics ? politics.treasury : 0,
    };
  }

  /**
   * Basis-Tick: Prüft alle Bau-Warteschlangen auf fällige Aufträge (Zero-GC im Normalfall).
   * @param {number} tick
   */
  _onBaseTick(tick) {
    this._currentBaseTick = tick;

    const factions = this._gameState.factions;
    for (const key in factions) {
      const factionObj = factions[key];
      if (!factionObj || !Array.isArray(factionObj.recruitmentQueue)) continue;
      const queue = factionObj.recruitmentQueue;
      if (queue.length === 0) continue;

      let i = 0;
      while (i < queue.length) {
        const order = queue[i];
        if (tick >= order.readyAtBaseTick) {
          queue.splice(i, 1);
          this._completeOrder(order);
        } else {
          i += 1;
        }
      }
    }
  }

  /**
   * Schließt einen Auftrag ab: erhöht Fähren-Pool oder spawnt Schiff/Legion an Hafen/Stadt.
   * @param {RecruitmentOrder} order
   */
  _completeOrder(order) {
    if (order.kind === 'transport') {
      // 4. Schiffstyp: kein Karten-Spawn, sondern direkt in den Fraktions-Fähren-Pool!
      const pool = this._unitsModule.addTransports(order.faction, 1);
      this._eventBus.emit('recruitment:completed', {
        faction: order.faction,
        order,
        unit: null,
        pool,
      });
      return;
    }

    if (order.kind === 'fleet') {
      const port =
        (order.portId ? this._mapGrid.getPort(order.portId) : null) ||
        this._mapGrid.getPortsByFaction(order.faction)[0] ||
        null;
      if (!port) return;

      const shipClassKey = order.shipClass && !SHIP_CLASSES[order.shipClass]?.isPoolOnly
        ? order.shipClass
        : 'trireme';
      const spec = SHIP_CLASSES[shipClassKey];
      const fleetNum = this._nextFleetNum++;
      const unitName = `Classis ${toRomanNumeral(fleetNum)} ${spec.label}`;

      const unit = this._unitsModule.spawnUnit({
        name: unitName,
        faction: order.faction,
        allegiance: 'senate',
        type: 'fleet',
        shipClass: shipClassKey,
        shipCount: 1,
        col: port.col,
        row: port.row,
      });

      this._eventBus.emit('recruitment:completed', {
        faction: order.faction,
        order,
        unit,
        pool: this._unitsModule.getTransportPool(order.faction),
      });
      return;
    }

    if (order.kind === 'legion') {
      const city =
        (order.cityId ? this._mapGrid.getCity(order.cityId) : null) ||
        this._mapGrid.getCitiesByFaction(order.faction)[0] ||
        null;
      if (!city) return;

      const legionNum = this._nextLegionNum++;
      const cognomen = ROMAN_LEGION_COGNOMINA[(legionNum - 2) % ROMAN_LEGION_COGNOMINA.length];
      const unitName = `Legio ${toRomanNumeral(legionNum)} ${cognomen}`;

      const unit = this._unitsModule.spawnUnit({
        name: unitName,
        faction: order.faction,
        allegiance: 'senate',
        type: 'legion',
        col: city.col,
        row: city.row,
      });

      this._eventBus.emit('recruitment:completed', {
        faction: order.faction,
        order,
        unit,
        pool: this._unitsModule.getTransportPool(order.faction),
      });
    }
  }
}
