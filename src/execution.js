const Execution = (() => {
  'use strict';

  const engine = typeof module !== 'undefined' ? require('./engine.js') : Engine;
  const msPerMinute = 60_000;
  const tradeGross = 'trade-gross';

  function cents(value) {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  function roundPrice(value, product) {
    return Number(value.toFixed(product.decimals));
  }

  function closeTime(row) {
    return (row[0] + (row[6] === 'auction' ? 0 : 1)) * msPerMinute;
  }

  function locked(price, side, limits) {
    return Boolean(limits && (side > 0 ? price >= limits.up : price <= limits.down));
  }

  function stockLimits(limits, product) {
    if (!Number.isFinite(limits?.down) || !Number.isFinite(limits?.up) || limits.down <= 0 || limits.up < limits.down) return null;
    const down = engine.snapPrice(limits.down, 1, product);
    const up = engine.snapPrice(limits.up, -1, product);
    return down <= up ? { down, up } : null;
  }

  function stockQuote(price, product, limits) {
    if (!Number.isFinite(price) || price <= 0 || !limits) return null;
    const quote = engine.snapPrice(price, 0, product);
    return quote >= limits.down && quote <= limits.up ? quote : null;
  }

  function stepPrice(price, steps, product) {
    return product.kind === 'stock' ? engine.moveTicks(price, steps, product) : roundPrice(price + steps * product.tick, product);
  }

  function marketFill(reference, side, product, rules, limits) {
    const steps = side * rules.slippage;
    const adjusted = product.kind === 'stock' ? stepPrice(reference, steps, product) : reference + steps * product.tick;
    const price = roundPrice(limits ? Math.max(limits.down, Math.min(limits.up, adjusted)) : adjusted, product);
    const slippageTicks = product.kind === 'stock' ? Math.abs(engine.tickDistance(reference, price, product)) :
      Math.round(side * (price - reference) / product.tick);
    return { price, reference, slippageTicks };
  }

  function orderCosts(symbol, product, price, side, rules, quantity, overnight = false) {
    if (product.kind === 'stock') {
      const turnover = Math.round(price * product.point);
      const intradayTax = !overnight && (product.day == null ||
        (product.day >= '2017-04-28' && product.day <= '2027-12-31'));
      const rawFee = turnover * 1425 * rules.feeDiscount / 1_000_000;
      // 舊設定未啟用最低費時，沿用每張取整的成本。
      const totalFee = rules.minimumFee > 0 ? Math.max(rules.minimumFee, Math.round(rawFee * quantity)) :
        Math.round(rawFee) * quantity;
      const tax = side < 0 ? Math.floor(turnover * (product.etf ? 10 : intradayTax ? 15 : 30) / 10_000) : 0;
      return Array.from({ length: quantity }, (_, index) =>
        ({ fee: Math.floor(totalFee / quantity) + (index < totalFee % quantity ? 1 : 0), tax }));
    }
    const fee = cents(rules.fee);
    const tax = symbol === 'TX' ? Math.round(price * product.point * 0.00002) : 0;
    return Array.from({ length: quantity }, () => ({ fee, tax }));
  }

  function initialExcursions(at, precision, quantity) {
    const zero = { points: 0, money: 0, at, precision, quantity,
      moneyAt: at, moneyPrecision: precision, moneyQuantity: quantity };
    return { mae: zero, mfe: zero };
  }

  function peak(previous, points, money, at, precision, quantity) {
    if (points <= previous.points && money <= previous.money) return previous;
    const next = { ...previous };
    if (points > previous.points) Object.assign(next, { points, at, precision, quantity });
    if (money > previous.money) Object.assign(next, { money, moneyAt: at, moneyPrecision: precision, moneyQuantity: quantity });
    return next;
  }

  function enter(symbol, product, direction, row, atm, rules = {}, limits, openSecond = null) {
    const stock = product.kind === 'stock';
    const executionRules = { slippage: rules.slippage ?? 1, touch: rules.touch ?? false };
    if (stock) {
      executionRules.feeDiscount = rules.feeDiscount ?? 1;
      executionRules.minimumFee = rules.minimumFee ?? 0;
    } else executionRules.fee = rules.fee ?? 0;
    if (![1, -1].includes(direction) || !Number.isSafeInteger(executionRules.slippage) ||
        executionRules.slippage < 0 || (stock ? !Number.isFinite(executionRules.feeDiscount) ||
          executionRules.feeDiscount < 0 || executionRules.feeDiscount > 1 ||
          !Number.isSafeInteger(executionRules.minimumFee) || executionRules.minimumFee < 0 :
          !Number.isFinite(executionRules.fee) || executionRules.fee < 0) ||
        typeof executionRules.touch !== 'boolean' || !atm.legs.length) {
      throw new Error('成交方向、費用或委託設定有誤。');
    }
    if (stock) limits = stockLimits(limits, product);
    else executionRules.fee = cents(executionRules.fee);
    const reference = stock ? stockQuote(row[1], product, limits) : row[1];
    if (reference === null || locked(reference, direction, limits)) return null;

    const fill = marketFill(reference, direction, product, executionRules, limits);
    const at = row[0] * msPerMinute + (openSecond ?? 0) * 1000;
    const precision = openSecond == null ? 'open' : 'tick';
    const entryCosts = orderCosts(symbol, product, fill.price, direction, executionRules, atm.legs.length);
    const legs = atm.legs.map((plan, index) => {
      let stop, target, loss;
      if (stock) {
        ({ stop, target } = engine.orderLevels(fill.price, direction, plan, atm.unit, product));
        loss = roundPrice(Math.abs(fill.price - stop), product);
      } else {
        loss = engine.distance(plan.stop, atm.unit, product, true);
        const profit = engine.distance(plan.target, atm.unit, product, false);
        stop = roundPrice(fill.price - direction * loss, product);
        target = roundPrice(fill.price + direction * profit, product);
      }
      return {
        entry: fill.price, entryAt: at, initialStop: stop, stop, target, exit: null,
        pendingExit: null, mae: 0, mfe: 0, risk: cents(loss * product.point),
        excursions: initialExcursions(at, precision, 1),
        entryFee: entryCosts[index].fee, entryTax: entryCosts[index].tax, entrySlippageTicks: fill.slippageTicks,
      };
    });

    const excursions = initialExcursions(at, precision, legs.length);
    return {
      symbol, product, direction, entry: fill.price, entryReference: reference,
      entryAt: at, entryPrecision: precision,
      entrySlippageTicks: fill.slippageTicks, entryFee: legs[0].entryFee, entryTax: legs[0].entryTax,
      atm: { ...atm, legs: atm.legs.map(leg => ({ ...leg })) }, rules: executionRules,
      legs, excursions, excursionBasis: tradeGross,
      alternate: { legs: copyLegs(legs), excursions, excursionBasis: tradeGross }, ambiguities: [], dualTouches: [],
      excursionModel: 'quotes',
    };
  }

  function copyLegs(legs) {
    return legs.map(leg => ({ ...leg }));
  }

  function measure(position, state, quote, at, precision, quantity) {
    if (!quantity) return;
    const change = roundPrice(position.direction * (quote - position.entry), position.product);
    state.mae = Math.max(state.mae ?? 0, -change);
    state.mfe = Math.max(state.mfe ?? 0, change);
    if (state.excursions) {
      const pointValue = quantity * position.product.point;
      recordPeaks(state, change, cents(-change * pointValue), cents(change * pointValue), at, precision, quantity);
    }
  }

  function recordPeaks(state, points, adverseMoney, favorableMoney, at, precision, quantity) {
    const { mae, mfe } = state.excursions;
    const nextMAE = peak(mae, -points, adverseMoney, at, precision, quantity);
    const nextMFE = peak(mfe, points, favorableMoney, at, precision, quantity);
    if (nextMAE !== mae || nextMFE !== mfe) state.excursions = { mae: nextMAE, mfe: nextMFE };
  }

  function grossAt(position, legs, quote) {
    return cents(legs.reduce((total, leg) => total + (leg.exit?.gross ??
      (quote - leg.entry) * position.direction * position.product.point), 0));
  }

  function measureTrade(position, branch, gross, at, precision) {
    const quantity = branch.legs.length;
    const points = gross / (quantity * position.product.point);
    recordPeaks(branch, points, -gross, gross, at, precision, quantity);
  }

  function measureQuote(position, branch, quote, at, precision, quantity) {
    if (!quantity) return;
    if (branch.excursionBasis === tradeGross) {
      measureTrade(position, branch, grossAt(position, branch.legs, quote), at, precision);
    } else {
      measure(position, branch, quote, at, precision, quantity);
    }
  }

  function fillAmounts(position, leg, fill, { fee, tax }) {
    const points = roundPrice(position.direction * (fill.price - position.entry), position.product);
    const gross = cents(points * position.product.point);
    const cost = cents(leg.entryFee + leg.entryTax + fee + tax);
    const net = cents(gross - cost);
    return { points, gross, net, money: net, fee, tax, cost };
  }

  function exitLeg(position, leg, fill, reason, at, precision, costs) {
    measure(position, leg, fill.price, at, precision, 1);
    leg.exit = { ...fill, at, precision, reason, ...fillAmounts(position, leg, fill, costs) };
    leg.pendingExit = null;
  }

  function targetTrigger(position, leg, limits) {
    const { direction } = position;
    if (limits && (leg.target < limits.down || leg.target > limits.up)) return direction * Infinity;
    if (position.rules.touch || leg.target === (direction > 0 ? limits?.up : limits?.down)) return leg.target;
    const triggered = stepPrice(leg.target, position.direction, position.product);
    return triggered === leg.target && position.product.kind === 'stock' ? position.direction * Infinity : triggered;
  }

  function estimateOrder(symbol, product, direction, reference, atm, rules, limits) {
    if (!Number.isFinite(reference)) return null;
    if (product.kind === 'stock') limits = stockLimits(limits, product);
    const position = enter(symbol, product, direction, [0, reference], atm, rules, limits);
    if (!position) return null;
    const { legs, rules: executionRules } = position;
    const side = -direction;
    const roundTrip = marketFill(position.entryReference, side, product, executionRules, limits);
    const roundTripFees = orderCosts(symbol, product, roundTrip.price, side, executionRules, legs.length);
    const roundTripNet = cents(legs.reduce((total, leg, index) =>
      total + fillAmounts(position, leg, roundTrip, roundTripFees[index]).net, 0));
    const targets = legs.map(leg => {
      const trigger = targetTrigger(position, leg, limits);
      if (!Number.isFinite(trigger) || locked(trigger, side, limits) ||
          (limits && (trigger < limits.down || trigger > limits.up))) return null;
      return fillAmounts(position, leg, { price: leg.target },
        orderCosts(symbol, product, leg.target, side, executionRules, 1)[0]);
    });
    const stops = legs.map(leg => {
      if (limits && (leg.stop < limits.down || leg.stop > limits.up || locked(leg.stop, side, limits))) return null;
      const fill = marketFill(leg.stop, side, product, executionRules, limits);
      return fillAmounts(position, leg, fill, orderCosts(symbol, product, fill.price, side, executionRules, 1)[0]);
    });
    const targetReachable = targets.every(Boolean);
    const stopReachable = stops.every(Boolean);
    const targetNet = targetReachable ? cents(targets.reduce((total, leg) => total + leg.net, 0)) : null;
    const stopNet = stopReachable ? cents(stops.reduce((total, leg) => total + leg.net, 0)) : null;
    return {
      entryPrice: position.entry, roundTripCost: Math.max(0, -roundTripNet),
      roundTripReachable: !locked(position.entryReference, side, limits),
      targetReachable, targetNet,
      targetCost: targetReachable ? cents(targets.reduce((total, leg) => total + leg.cost, 0)) : null,
      stopReachable, stopNet, stopCost: stopReachable ? cents(stops.reduce((total, leg) => total + leg.cost, 0)) : null,
      breakEvenWinRate: targetNet > 0 && stopNet < 0 ? -stopNet / (targetNet - stopNet) : null,
    };
  }

  function settleFills(position, branch, fills, at, precision, combinedFill = null) {
    let quantity = branch.legs.filter(leg => !leg.exit).length;
    const useTradeGross = branch.excursionBasis === tradeGross;
    const { symbol, product, direction, rules } = position;
    const combinedCosts = combinedFill && orderCosts(symbol, product, combinedFill.price, -direction, rules, fills.length);
    // 同一筆行情觸發多口時，先結清較早可達的限價口。
    fills.sort((a, b) => position.direction * (a.fill.price - b.fill.price));
    for (const [index, { leg, fill, reason }] of fills.entries()) {
      if (!useTradeGross) measure(position, branch, fill.price, at, precision, quantity);
      const costs = combinedCosts?.[index] ?? orderCosts(symbol, product, fill.price, -direction, rules, 1)[0];
      exitLeg(position, leg, fill, reason, at, precision, costs);
      if (useTradeGross) {
        measureTrade(position, branch, grossAt(position, branch.legs, fill.reference), at, precision);
      }
      quantity--;
    }
    if (combinedFill) delete branch.pendingFlatten;
    return quantity;
  }

  function firstNonManualLeg(legs) {
    return legs.find(leg => !leg.exit || leg.exit.reason !== 'manual') ?? null;
  }

  function checkPrice(position, branch, quote, at, precision, limits) {
    const { legs } = branch;
    const side = -position.direction;
    const trigger = firstNonManualLeg(legs);
    const moveToBreakEven = position.atm.be && trigger && !trigger.exit;
    const fills = [];
    for (const leg of legs) {
      if (leg.exit) continue;
      const stop = position.direction * (quote - leg.stop) <= 0;
      if (leg.pendingExit || stop) {
        const reason = leg.pendingExit ?? (leg.stop === position.entry ? 'breakeven' : 'stop');
        if (locked(quote, side, limits)) {
          leg.pendingExit = reason;
          continue;
        }
        fills.push({ leg, fill: marketFill(quote, side, position.product, position.rules, limits), reason });
      } else if (position.direction * (quote - targetTrigger(position, leg, limits)) >= 0 &&
          !locked(quote, side, limits)) {
        fills.push({ leg, fill: { price: leg.target, reference: leg.target, slippageTicks: 0 }, reason: 'target' });
      }
    }

    const quantity = settleFills(position, branch, fills, at, precision, branch.pendingFlatten ? fills[0]?.fill : null);
    measureQuote(position, branch, quote, at, precision, quantity);
    for (const leg of legs) {
      if (!leg.exit) measure(position, leg, quote, at, precision, 1);
    }

    if (moveToBreakEven && trigger.exit?.reason === 'target') {
      for (const leg of legs) {
        if (!leg.exit && !leg.pendingExit) leg.stop = position.entry;
      }
    }
  }

  function movePrice(position, branch, from, to, at, limits) {
    const { legs } = branch;
    const direction = Math.sign(to - from);
    while (from !== to && legs.some(leg => !leg.exit)) {
      let next = to;
      for (const leg of legs) {
        if (leg.exit) continue;
        for (const level of [leg.stop, targetTrigger(position, leg, limits)]) {
          if (direction * (level - from) > 0 && direction * (level - next) < 0) next = level;
        }
        if (leg.pendingExit && locked(from, -position.direction, limits) && !locked(to, -position.direction, limits)) {
          const unlocked = stepPrice(from, direction, position.product);
          if (direction * (unlocked - next) < 0) next = unlocked;
        }
      }
      checkPrice(position, branch, next, at, 'minute', limits);
      from = next;
    }
    return to;
  }

  function advanceOHLC(position, branch, row, preferStop, limits) {
    const { legs } = branch;
    const [minute, open, high, low, close] = row;
    const adverse = position.direction > 0 ? low : high;
    const favorable = position.direction > 0 ? high : low;
    const closeAt = closeTime(row);
    const trigger = firstNonManualLeg(legs);
    checkPrice(position, branch, open, minute * msPerMinute, 'open', limits);
    if (!preferStop) {
      const adverseBeforeBreakEven = position.atm.be && trigger && !trigger.exit &&
        legs.every(leg => leg.exit || (!leg.pendingExit && position.direction * (adverse - leg.stop) > 0));
      const first = adverseBeforeBreakEven ? adverse : favorable;
      const second = adverseBeforeBreakEven ? favorable : adverse;
      movePrice(position, branch, open, first, closeAt, limits);
      movePrice(position, branch, first, second, closeAt, limits);
      movePrice(position, branch, second, close, closeAt, limits);
      return;
    }

    let quote = movePrice(position, branch, open, adverse, closeAt, limits);
    const firstTarget = trigger ? targetTrigger(position, trigger, limits) : null;
    if (position.atm.be && trigger && !trigger.exit && legs.some(leg => !leg.exit && leg !== trigger) &&
        firstTarget != null &&
        position.direction * (favorable - firstTarget) >= 0 &&
        position.direction * (adverse - position.entry) <= 0) {
      // shortcut: 只比較兩條可行 OHLC 路徑，取得逐筆後改用實際觸價順序。
      quote = movePrice(position, branch, quote, firstTarget, closeAt, limits);
      if (trigger.exit?.reason === 'target') {
        quote = movePrice(position, branch, quote, adverse, closeAt, limits);
      }
    }
    movePrice(position, branch, quote, favorable, closeAt, limits);
    movePrice(position, branch, favorable, close, closeAt, limits);
  }

  function compareOutcomes(position, before, after, other, row, affected, limits) {
    const [, open, high, low] = row;
    for (const [index, leg] of after.entries()) {
      const alternate = other[index];
      const old = before[index];
      if (leg.exit?.reason === alternate.exit?.reason && leg.exit?.price === alternate.exit?.price &&
          (leg.exit || (leg.stop === alternate.stop && leg.pendingExit === alternate.pendingExit))) continue;
      const adverse = position.direction > 0 ? low : high;
      const favorable = position.direction > 0 ? high : low;
      const dual = position.direction * (adverse - old.stop) <= 0 &&
        position.direction * (favorable - targetTrigger(position, old, limits)) >= 0 &&
        position.direction * (open - old.stop) > 0 &&
        position.direction * (open - targetTrigger(position, old, limits)) < 0;
      const be = leg.exit?.reason === 'breakeven' || alternate.exit?.reason === 'breakeven';
      if (affected.get(index + 1) !== 'dual-touch') {
        affected.set(index + 1, dual ? 'dual-touch' : be ? 'breakeven-sequence' : 'intrabar-order');
      }
    }
  }

  function advance(position, row, ticks, limits) {
    if ((row[0] + 1) * msPerMinute <= position.entryAt ||
        (done(position) && alternativeDone(position))) return;

    const { product } = position;
    const stock = product.kind === 'stock';
    if (stock) {
      limits = stockLimits(limits, product);
      const quotes = row.slice(1, 5).map(price => stockQuote(price, product, limits));
      if (quotes.includes(null)) return;
      row = [row[0], ...quotes, ...row.slice(5)];
    }
    const [, , high, low] = row;
    const adverse = position.direction > 0 ? low : high;
    const favorable = position.direction > 0 ? high : low;
    const dual = position.legs.map((leg, index) => !leg.exit &&
      position.direction * (adverse - leg.stop) <= 0 &&
      position.direction * (favorable - targetTrigger(position, leg, limits)) >= 0 ? index + 1 : null).filter(Boolean);
    if (dual.length) position.dualTouches.push({ minute: row[0], legs: dual, tickData: Boolean(ticks?.length) });

    if (ticks?.length) {
      for (const [second, rawQuote] of ticks) {
        const at = (row[0] * 60 + second) * 1000;
        if (at < position.entryAt) continue;
        const quote = stock ? stockQuote(rawQuote, product, limits) : rawQuote;
        if (quote === null) continue;
        checkPrice(position, position, quote, at, 'tick', limits);
        checkPrice(position, position.alternate, quote, at, 'tick', limits);
        if (done(position) && alternativeDone(position)) break;
      }
      return;
    }

    position.excursionModel = 'ohlc-path';
    const affected = new Map();
    const branches = [position, position.alternate];
    for (const [index, branch] of branches.entries()) {
      const { legs } = branch;
      if (legs.every(leg => leg.exit)) continue;
      const before = copyLegs(legs);
      const other = { legs: copyLegs(legs), pendingFlatten: branch.pendingFlatten };
      advanceOHLC(position, branch, row, index === 0, limits);
      advanceOHLC(position, other, row, index !== 0, limits);
      compareOutcomes(position, before, legs, other.legs, row, affected, limits);
    }
    if (affected.size) {
      position.ambiguities.push({
        minute: row[0], at: closeTime(row),
        legs: [...affected].map(([leg, kind]) => ({ leg, kind })),
      });
    }
  }

  function flattenIndices(legs, price, quantity, includePending = false) {
    // 新送的手動平倉略過已掛 pendingExit 的口；全平／解鎖成交則一併納入。
    const open = legs.map((leg, index) => ({ leg, index }))
      .filter(item => !item.leg.exit && (includePending || !item.leg.pendingExit));
    if (quantity == null || quantity >= open.length) return open.map(item => item.index);
    // 預設先平 ATM 目標距離目前報價最近的未平倉口／張。
    return open.slice()
      .sort((a, b) => Math.abs(a.leg.target - price) - Math.abs(b.leg.target - price) || a.index - b.index)
      .slice(0, Math.max(0, quantity))
      .map(item => item.index)
      .sort((a, b) => a - b);
  }

  function flatten(position, row, reason, limits, atClose = false, openSecond = null, quantity = null) {
    const { product } = position;
    const stock = product.kind === 'stock';
    if (stock) limits = stockLimits(limits, product);
    const rawPrice = row[atClose ? 4 : 1];
    delete position.flattenStatus;
    if (stock && (!limits || !Number.isFinite(rawPrice) || rawPrice <= 0)) {
      position.flattenStatus = 'invalid';
      if (atClose) {
        for (const branch of [position, position.alternate]) {
          for (const leg of branch.legs) {
            if (!leg.exit) leg.pendingExit ??= reason;
          }
        }
      }
      return done(position);
    }
    const price = stock ? stockQuote(rawPrice, product, limits) : rawPrice;
    if (price === null) {
      // 報價落在估算／官方漲跌停帶外：視為無效，與鎖死（恰在上下限）分開。
      position.flattenStatus = 'invalid';
      if (atClose) {
        for (const branch of [position, position.alternate]) {
          for (const leg of branch.legs) {
            if (!leg.exit) leg.pendingExit ??= reason;
          }
        }
      }
      return done(position);
    }
    const at = atClose ? closeTime(row) : row[0] * msPerMinute + (openSecond ?? 0) * 1000;
    const precision = atClose ? (row[6] === 'auction' ? 'auction' : 'close') : openSecond == null ? 'open' : 'tick';
    const side = -position.direction;
    const blocked = locked(price, side, limits);
    position.flattenStatus = blocked ? 'locked' : 'ok';
    // 指定口數時略過已掛單口；全平時含 pendingExit，才能在解鎖後一次結清。
    const shared = quantity == null ? null : flattenIndices(position.legs, price, quantity, false);
    for (const branch of [position, position.alternate]) {
      const indices = shared ?? flattenIndices(branch.legs, price, null, true);
      const open = indices.map(index => branch.legs[index]).filter(leg => leg && !leg.exit);
      if (!open.length) continue;
      if (blocked) {
        const fresh = open.filter(leg => !leg.pendingExit);
        if (!fresh.length) continue;
        if (fresh.length === branch.legs.filter(leg => !leg.exit && !leg.pendingExit).length &&
            stock && position.rules.minimumFee > 0) branch.pendingFlatten = true;
        measureQuote(position, branch, price, at, precision, fresh.length);
        for (const leg of fresh) {
          measure(position, leg, price, at, precision, 1);
          leg.pendingExit ??= reason;
        }
      } else {
        const fill = stock && atClose && row[6] === 'auction' ? { price, reference: price, slippageTicks: 0 } :
          marketFill(price, side, product, position.rules, limits);
        settleFills(position, branch, open.map(leg => ({ leg, fill, reason: leg.pendingExit ?? reason })), at, precision, fill);
      }
    }
    return done(position);
  }

  function done(position) {
    return position.legs.every(leg => leg.exit);
  }

  function alternativeDone(position) {
    return position.alternate.legs.every(leg => leg.exit);
  }

  function legSlippageCost(position, leg) {
    const { product } = position;
    if (product.kind === 'stock') {
      const entry = Math.abs(leg.entry - position.entryReference);
      const exit = leg.exit ? Math.abs(leg.exit.price - leg.exit.reference) : 0;
      return cents((entry + exit) * product.point);
    }
    return (leg.entrySlippageTicks + (leg.exit?.slippageTicks ?? 0)) * product.tick * product.point;
  }

  function summary(position, legs, excursions = null) {
    const complete = legs.every(leg => leg.exit);
    const filled = legs.filter(leg => leg.exit);
    const risk = cents(legs.reduce((total, leg) => total + leg.risk, 0));
    const fee = cents(legs.reduce((total, leg) => total + leg.entryFee + (leg.exit?.fee ?? 0), 0));
    const tax = cents(legs.reduce((total, leg) => total + leg.entryTax + (leg.exit?.tax ?? 0), 0));
    const cost = cents(fee + tax);
    const slippageCost = cents(legs.reduce((total, leg) => total + legSlippageCost(position, leg), 0));
    const realizedGross = cents(filled.reduce((total, leg) => total + leg.exit.gross, 0));
    const realizedNet = cents(filled.reduce((total, leg) => total + leg.exit.net, 0));
    return {
      legs: legs.map(leg => ({ ...leg, excursions: leg.excursions ?? null,
        ...(position.product.kind === 'stock' ? { slippageCost: legSlippageCost(position, leg) } : {}) })), excursions,
      complete, fee, tax, cost, slippageCost, risk, realizedGross, realizedNet,
      gross: complete ? realizedGross : null, net: complete ? realizedNet : null,
      netR: complete && risk ? realizedNet / risk : null,
      exitAt: complete ? Math.max(...filled.map(leg => leg.exit.at)) : null,
      mae: excursions?.mae.points ?? Math.max(...legs.map(leg => leg.mae)),
      mfe: excursions?.mfe.points ?? Math.max(...legs.map(leg => leg.mfe)),
    };
  }

  function lockedValuation(position, legs, price, at) {
    const open = legs.filter(leg => !leg.exit);
    if (!open.length || open.some(leg => !leg.pendingExit)) return null;

    const booked = summary(position, legs);
    const stock = position.product.kind === 'stock';
    const exit = orderCosts(position.symbol, position.product, price, -position.direction, position.rules, open.length, stock);
    const estimatedExitFee = cents(exit.reduce((total, lot) => total + lot.fee, 0));
    const estimatedExitTax = cents(exit.reduce((total, lot) => total + lot.tax, 0));
    const uncoveredShort = stock && position.direction < 0;
    const estimatedEntryTaxAdjustment = uncoveredShort ? open.reduce((total, leg) => {
      const [{ tax }] = orderCosts(position.symbol, position.product, leg.entry, -1, position.rules, 1, true);
      return total + Math.max(0, tax - leg.entryTax);
    }, 0) : 0;
    const fee = cents(booked.fee + estimatedExitFee);
    const tax = cents(booked.tax + estimatedExitTax + estimatedEntryTaxAdjustment);
    const cost = cents(fee + tax);
    const gross = grossAt(position, legs, price);
    const net = cents(gross - cost);
    return {
      at, price, quantity: open.length, closedQuantity: legs.length - open.length,
      gross, net, netR: booked.risk ? net / booked.risk : null, risk: booked.risk,
      fee, tax, cost, estimatedExitFee, estimatedExitTax,
      ...(uncoveredShort ? { uncoveredShort, estimatedEntryTaxAdjustment } : {}),
    };
  }

  function markLocked(position, row, limits, force = false) {
    const { product } = position;
    const stock = product.kind === 'stock';
    if (stock) limits = stockLimits(limits, product);
    let price = stock ? stockQuote(row[4], product, limits) : row[4];
    // 收盤估值：報價無效時仍用可顯示的收價估算，避免 complete:false 又不入帳。
    if (stock && price === null && Number.isFinite(row[4]) && row[4] > 0) {
      price = engine.snapPrice(row[4], 0, product);
    }
    const at = closeTime(row);
    const atLimit = (stock || position.symbol === 'TX') && limits &&
      price === (position.direction > 0 ? limits.down : limits.up);
    for (const branch of [position, position.alternate]) {
      const open = branch.legs.filter(leg => !leg.exit);
      const pending = open.length > 0 && open.every(leg => leg.pendingExit);
      // force：放棄回合時強制估值，不要求剛好鎖死在日限。
      const canMark = pending && Number.isFinite(price) && (force || atLimit || !limits || stock);
      branch.mark = canMark ? lockedValuation(position, branch.legs, price, at) : null;
      if (branch.mark && row[6] === 'auction') branch.mark.precision = 'auction';
      if (branch.mark && branch.excursionBasis === tradeGross) {
        measureTrade(position, branch, branch.mark.gross, at, branch.mark.precision ?? 'close');
      }
    }
    return Boolean(position.mark || position.alternate.mark);
  }

  function snapshot(position) {
    return {
      direction: position.direction, quantity: position.legs.length,
      entry: position.entry, entryReference: position.entryReference,
      entryAt: position.entryAt, entryPrecision: position.entryPrecision,
      entrySlippageTicks: position.entrySlippageTicks, atm: position.atm, rules: position.rules,
      ...summary(position, position.legs, position.excursions),
      excursionBasis: position.excursionBasis ?? null,
      mark: position.mark ?? null,
      alternate: {
        ...summary(position, position.alternate.legs, position.alternate.excursions),
        excursionBasis: position.alternate.excursionBasis ?? null,
        mark: position.alternate.mark ?? null,
      },
      ambiguous: position.ambiguities.length > 0,
      ambiguities: position.ambiguities.slice(),
      dualTouches: position.dualTouches.slice(), excursionModel: position.excursionModel,
    };
  }

  function unrealized(position, price) {
    const remaining = position.legs.filter(leg => !leg.exit).length;
    return cents((price - position.entry) * position.direction * position.product.point * remaining);
  }

  return { enter, estimateOrder, advance, flatten, markLocked, snapshot, done, alternativeDone, unrealized };
})();

if (typeof module !== 'undefined') module.exports = Execution;
