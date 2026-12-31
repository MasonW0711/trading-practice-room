const Performance = (() => {
  'use strict';

  const { products, accountKey, accountLabels, exitLabels, csvText, isFormal, expectancy, recordRiskVersion, preferredRiskVersion, unitOf } =
    typeof module !== 'undefined' ? require('./engine.js') : Engine;
  const accountTypes = {
    STOCK: { currency: 'TWD', market: 'stock' },
    TWD: { currency: 'TWD', market: 'futures' },
    USD: { currency: 'USD', market: 'futures' },
  };
  const finite = Number.isFinite;
  const rounded = (number, digits = 2) => Number(number.toFixed(digits));
  const pointValue = (amount, product) => finite(amount) ? rounded(amount / product.point, 10) : null;
  const sum = values => values.reduce((total, value) => total + value, 0);
  const mean = values => values.length ? sum(values) / values.length : null;
  const max = values => values.length ? values.reduce((largest, value) => Math.max(largest, value)) : null;
  const startingBalance = (capital, key) =>
    finite(capital?.[key]) && capital[key] >= 0 ? rounded(capital[key]) : 0;
  const nextBalance = (balance, net) => rounded(balance + net);
  const returnOn = (profit, notional) => finite(profit) && finite(notional) && notional > 0 ? profit / notional : null;

  // 練習入帳順序以本機帳本時刻為準，抽到的歷史日期可往前或往後跳。
  function bookingTime(row) {
    const time = Date.parse(row.bookedAt ?? '');
    return finite(time) ? time : Number.MAX_SAFE_INTEGER;
  }

  function legSlippage(leg, record, scenario, product, entry) {
    const { exit } = leg;
    if (finite(leg.slippageCost)) return leg.slippageCost;
    const entryReference = leg.entryReference ?? scenario.entryReference ?? record.entryReference;
    const entryCost = leg.entrySlippageCost ?? (finite(entry) && finite(entryReference) ?
      (entry - entryReference) * record.direction * product.point : leg.entrySlippageTicks * product.tick * product.point);
    const exitCost = !exit ? 0 : exit.slippageCost ?? (finite(exit.price) && finite(exit.reference) ?
      (exit.reference - exit.price) * record.direction * product.point : exit.slippageTicks * product.tick * product.point);
    return [entryCost, exitCost].every(finite) ? rounded(entryCost + exitCost) : null;
  }

  function legResult(leg, record, scenario, product) {
    const exit = leg.exit;
    const mark = !exit && scenario.mark;
    const entry = leg.entry ?? record.entry;
    const exitPrice = exit?.price ?? mark?.price ?? null;
    const gross = exit?.gross ?? (finite(exitPrice) && finite(entry)
      ? rounded((exitPrice - entry) * record.direction * product.point) : null);
    const estimatedFee = mark ? product.kind === 'stock' ?
      Math.floor(mark.estimatedExitFee / mark.quantity) +
        Number(scenario.legs.filter(item => !item.exit).indexOf(leg) < mark.estimatedExitFee % mark.quantity) :
      mark.estimatedExitFee / mark.quantity : 0;
    const estimatedTax = mark ? (mark.estimatedExitTax + (mark.estimatedEntryTaxAdjustment ?? 0)) / mark.quantity : 0;
    const fee = rounded((leg.entryFee ?? 0) + (exit?.fee ?? estimatedFee));
    const tax = rounded((leg.entryTax ?? 0) + (exit?.tax ?? estimatedTax));
    const cost = exit?.cost ?? ((exit || mark) && [fee, tax].every(finite) ? rounded(fee + tax) : null);
    const net = exit?.net ?? exit?.money ?? (finite(gross) && finite(cost) ? rounded(gross - cost) : null);
    const notional = product.kind === 'stock' && finite(entry) && entry > 0 ? entry * product.point : null;
    return {
      leg, entry, entryAt: leg.entryAt ?? record.entryAt, entryPrecision: leg.entryPrecision ?? record.entryPrecision, exitPrice,
      exitAt: exit?.at ?? mark?.at ?? null, exitTime: exit?.time ?? null,
      exitPrecision: exit?.precision ?? (mark ? mark.precision ?? 'close' : null),
      reason: exitLabels[exit?.reason] ?? (mark ? '鎖死未平倉（估值）' : '未平倉'),
      estimated: Boolean(mark), gross, net, cost, fee, tax,
      slippageCost: legSlippage(leg, record, scenario, product, entry),
      notional, grossReturn: returnOn(gross, notional), netReturn: returnOn(net, notional),
      grossPoints: finite(exit?.points) ? exit.points : pointValue(gross, product),
      netPoints: pointValue(net, product), excursions: leg.excursions ?? null,
    };
  }

  function settlement(record, scenario, product, legs) {
    const mark = scenario.complete === false ? scenario.mark ?? null : null;
    const closed = Boolean(scenario.legs?.length) && scenario.legs.every(leg => Boolean(leg.exit));
    if (closed && (scenario.gross == null || scenario.net == null) && !legs) {
      legs = scenario.legs.map(leg => legResult(leg, record, scenario, product));
    }
    const gross = mark?.gross ?? scenario.gross ??
      (closed && legs.every(leg => finite(leg.gross)) ? rounded(sum(legs.map(leg => leg.gross))) : null);
    const net = mark?.net ?? scenario.net ??
      (closed && legs.every(leg => finite(leg.net)) ? rounded(sum(legs.map(leg => leg.net))) : null);
    const settled = Boolean(closed || mark) && finite(net) && finite(gross);
    return { mark, closed, gross, net, settled };
  }

  function scenarioResult(record, scenario, product) {
    const legs = (scenario.legs ?? []).map(leg => legResult(leg, record, scenario, product));
    const { mark, closed, gross, net, settled } = settlement(record, scenario, product, legs);
    const lastExit = legs.reduce((last, leg) => leg.exitAt && (!last || leg.exitAt > last.exitAt) ? leg : last, null);
    const exitAt = mark?.at ?? scenario.exitAt ?? (closed ? lastExit?.exitAt ?? null : null);
    const fee = mark?.fee ?? scenario.fee;
    const slippageCost = scenario.slippageCost ?? (legs.length && legs.every(leg => finite(leg.slippageCost))
      ? rounded(sum(legs.map(leg => leg.slippageCost))) : null);
    const notional = settled && legs.every(leg => finite(leg.notional)) ? sum(legs.map(leg => leg.notional)) : null;
    const hasFee = fee > 0 || legs.some(leg => leg.fee > 0);
    return {
      legs, mark, settled, estimated: Boolean(mark),
      gross, net,
      grossPoints: pointValue(product.kind === 'stock' && legs.length && finite(gross) ? gross / legs.length : gross, product),
      netPoints: pointValue(product.kind === 'stock' && legs.length && finite(net) ? net / legs.length : net, product),
      grossReturn: returnOn(gross, notional), netReturn: returnOn(net, notional),
      cost: mark?.cost ?? scenario.cost ?? (settled ? rounded(gross - net) : null),
      fee, tax: mark?.tax ?? scenario.tax, slippageCost,
      missingFee: product.kind === 'stock' ? !(record.rules?.feeDiscount > 0 || hasFee) :
        finite(record.rules?.fee) ? record.rules.fee <= 0 : !hasFee,
      entryAt: scenario.entryAt ?? record.entryAt,
      entryPrecision: scenario.entryPrecision ?? record.entryPrecision,
      exitAt, exitPrecision: mark ? mark.precision ?? 'close' :
        scenario.exitPrecision ?? (exitAt && exitAt === lastExit?.exitAt ? lastExit.exitPrecision : null),
      exitPrice: settled && legs.every(leg => finite(leg.exitPrice)) ? mean(legs.map(leg => leg.exitPrice)) : null,
      excursions: scenario.excursions ?? null, excursionBasis: scenario.excursionBasis ?? null,
    };
  }

  function metric(values, decimals) {
    const n = values.length;
    const positive = values.filter(value => value > 0);
    const negative = values.filter(value => value < 0).map(value => -value);
    const wins = positive.length;
    const losses = negative.length;
    const flats = n - wins - losses;
    const avgWin = mean(positive);
    const avgLoss = mean(negative);
    const payoff = avgWin == null || avgLoss == null ? null : avgWin / avgLoss;
    const winRate = n ? wins / n : null;
    const lossRate = n ? losses / n : null;
    const breakEven = payoff == null ? null : 1 / (1 + payoff);
    const total = decimals == null ? sum(values) : rounded(sum(values), decimals);
    return {
      n, wins, losses, flats, winRate, lossRate, avgWin, avgLoss, payoff, breakEven,
      breakEvenIncludingFlats: breakEven == null ? null : breakEven * (n - flats) / n,
      expectancy: n ? total / n : null, total,
    };
  }

  function outcomeStats(rows, symbol, market) {
    return Object.fromEntries(['gross', 'net'].map(key => [key, {
      money: metric(rows.map(row => row[key]).filter(finite), 2),
      points: symbol ? metric(rows.map(row => row[key + 'Points']).filter(finite), 10) : null,
      returns: market === 'stock' ? metric(rows.map(row => row[key + 'Return']).filter(finite)) : null,
    }]));
  }

  function excursionStats(rows, symbol) {
    const known = rows.filter(row => row.excursionBasis === 'trade-gross' && row.legs.length &&
      ['mae', 'mfe'].every(kind => {
        const value = row.excursions?.[kind];
        return finite(value?.points) && finite(value.money);
      }));
    const peak = kind => {
      const values = known.map(row => row.excursions[kind]);
      const money = values.map(value => value.money);
      const points = values.map(value => value.points);
      return {
        averageMoney: mean(money), maxMoney: max(money),
        averagePoints: symbol ? mean(points) : null, maxPoints: symbol ? max(points) : null,
      };
    };
    const giveback = sample => {
      const money = sample.map(row => row.excursions.mfe.money - row.gross);
      return { averageMoney: mean(money), averagePoints: symbol ?
        mean(money.map((value, index) => pointValue(value / sample[index].legs.length, products[symbol]))) : null };
    };
    const winners = known.filter(row => row.gross > 0);
    return {
      n: known.length, mae: peak('mae'), mfe: peak('mfe'),
      legacyCount: rows.filter(row => row.excursions && row.excursionBasis !== 'trade-gross').length,
      giveback: giveback(known), winningGiveback: { n: winners.length, ...giveback(winners) },
    };
  }

  function group(source, key, version, symbol = null, method = null) {
    const { currency, market } = accountTypes[key];
    const rows = source.filter(row => row.version === version);
    const paired = rows.filter(row => row.alternate?.settled);
    const revealed = rows.filter(row => row.record.day);
    const firstInProduct = revealed.filter(row => row.record.drawNumber === 1);
    const firstDrawRows = firstInProduct.filter(row => row.record.crossRevealed === false &&
      row.record.warmupRevealed === false);
    const slippage = rows.map(row => row.slippageCost).filter(finite);
    return {
      kind: method == null ? symbol ? 'product' : 'currency' : 'method',
      accountKey: key, currency, market, symbol, method, version,
      otherRuleCount: source.length - rows.length,
      estimatedCount: rows.filter(row => row.estimated).length,
      missingFeeCount: rows.filter(row => row.missingFee).length,
      ambiguousCount: rows.filter(row => row.record.ambiguous).length,
      slippageCost: slippage.length ? rounded(sum(slippage)) : null,
      slippageKnownCount: slippage.length,
      ...outcomeStats(rows, symbol, market),
      perContract: outcomeStats(rows.flatMap(row => row.legs), symbol, market),
      rExpectancy: expectancy(rows.map(row => row.record)),
      sampling: {
        dayCount: new Set(revealed.map(row => row.record.day)).size,
        repeatedCount: revealed.filter(row => row.record.crossRevealed === true ||
          row.record.warmupRevealed === true ||
          (Number.isInteger(row.record.drawNumber) && row.record.drawNumber > 1)).length,
        crossRepeatedCount: revealed.filter(row => row.record.crossRevealed === true).length,
        unknownCrossCount: firstInProduct.filter(row => typeof row.record.crossRevealed !== 'boolean').length,
        warmupCount: revealed.filter(row => row.record.warmupRevealed === true).length,
        unknownWarmupCount: firstInProduct.filter(row => row.record.crossRevealed === false &&
          typeof row.record.warmupRevealed !== 'boolean').length,
        firstDrawDayCount: new Set(firstDrawRows.map(row => row.record.day)).size,
        firstDraw: outcomeStats(firstDrawRows, symbol, market),
      },
      paired: { ...outcomeStats(paired, symbol, market), estimatedCount: paired.filter(row => row.estimated).length },
      alternate: { ...outcomeStats(paired.map(row => row.alternate), symbol, market),
        estimatedCount: paired.filter(row => row.alternate.estimated).length },
      excursions: excursionStats(rows, symbol),
    };
  }

  function accountBalance(records, capital, key) {
    let balance = startingBalance(capital, key);
    const formal = records.filter(record => record.type === 'trade' &&
      Object.hasOwn(products, record.symbol) && accountKey(products[record.symbol]) === key && isFormal(record));
    formal.sort((a, b) => bookingTime(a) - bookingTime(b));
    for (const record of formal) {
      const { settled, net } = settlement(record, record, products[record.symbol]);
      if (settled) balance = nextBalance(balance, net);
    }
    return balance;
  }

  function build(records, capital = {}, { symbol = '', method = '', currency = '', market = '', version = '',
    limitsEstimated = '' } = {}) {
    const rows = [];
    for (const record of records) {
      const product = Object.hasOwn(products, record.symbol) ? products[record.symbol] : null;
      if (record.type !== 'trade' || !product) continue;
      const result = scenarioResult(record, record, product);
      const key = accountKey(product);
      rows.push({
        ...result, record, symbol: record.symbol, accountKey: key, ...accountTypes[key], version: recordRiskVersion(record),
        formal: isFormal(record) && result.settled,
        bookedAt: record.bookedAt ?? null, balance: null,
        alternate: record.alternate ? scenarioResult(record, record.alternate, product) : null,
      });
    }
    rows.sort((a, b) => bookingTime(a) - bookingTime(b));
    const formal = rows.filter(row => row.formal);
    const accounts = Object.fromEntries(Object.entries(accountTypes).map(([key, type]) => {
      const starting = startingBalance(capital, key);
      const curve = [{ bookedAt: null, balance: starting, estimated: false, id: null }];
      let balance = starting;
      let estimatedCount = 0;
      for (const row of formal.filter(row => row.accountKey === key)) {
        balance = nextBalance(balance, row.net);
        row.balance = balance;
        if (row.estimated) estimatedCount++;
        curve.push({ bookedAt: row.bookedAt, balance, estimated: row.estimated, id: row.record.id });
      }
      const total = rounded(balance - starting);
      return [key, { accountKey: key, ...type, capital: starting, total, balance, curve,
        estimatedCount, returnRate: starting > 0 ? total / starting : null }];
    }));

    const visible = rows.filter(row => (!symbol || row.symbol === symbol) &&
      (!currency || row.currency === currency) && (!market || row.market === market) &&
      (!method || row.record.method === method) &&
      (limitsEstimated === '' ||
        (limitsEstimated === 'yes' && row.record.limitsEstimated === true) ||
        (limitsEstimated === 'no' && row.record.limitsEstimated === false)));
    const visibleFormal = visible.filter(row => row.formal);
    const riskVersionsByAccount = {};
    const groups = [];
    for (const [key, type] of Object.entries(accountTypes)) {
      if ((currency && type.currency !== currency) || (market && type.market !== market) ||
          (symbol && (!Object.hasOwn(products, symbol) || accountKey(products[symbol]) !== key))) continue;
      const accountRows = visibleFormal.filter(row => row.accountKey === key);
      const selectedVersion = (typeof version === 'string' ? version : version?.[key]) ||
        preferredRiskVersion(accountRows.map(row => row.record));
      riskVersionsByAccount[key] = selectedVersion;
      groups.push(group(accountRows, key, selectedVersion));
      const symbols = symbol ? [symbol] : new Set(visible.filter(row => row.accountKey === key).map(row => row.symbol));
      for (const item of symbols) {
        const productRows = accountRows.filter(row => row.symbol === item);
        groups.push(group(productRows, key, selectedVersion, item));
        for (const name of new Set(productRows.map(row => row.record.method))) {
          groups.push(group(productRows.filter(row => row.record.method === name), key, selectedVersion, item, name));
        }
      }
    }
    const selectedVersions = new Set(Object.values(riskVersionsByAccount).filter(Boolean));
    const riskVersion = selectedVersions.size === 1 ? selectedVersions.values().next().value : undefined;
    return { rows: visible, accounts, groups, riskVersion, riskVersionsByAccount,
      methods: [...new Set(rows.map(row => row.record.method))].sort((a, b) => a.localeCompare(b, 'zh-TW')) };
  }

  const reportHeaders = [
    '種類', '情境', '交易日', '台北進場時刻', '記帳時間 UTC', '幣別', '商品', '進場方式', '方向', '理由', '口數／第幾口',
    '停損規則版本', '進場時間 UTC', '進場時間精度', '進場價', '出場或估值時間 UTC', '出場或估值時間精度', '出場或估值價',
    '出場原因', '估值', '順序不明', '樣本',
    '毛點數', '淨點數', '毛損益', '毛損益口徑', '淨損益', '費稅', '滑價金額', '期初本金', '餘額', '報酬率',
    'MAE／MFE點數單位', 'MAE點數', 'MAE點數時間 UTC', 'MAE點數時間精度', 'MAE金額', 'MAE金額時間 UTC', 'MAE金額時間精度',
    'MFE點數', 'MFE點數時間 UTC', 'MFE點數時間精度', 'MFE金額', 'MFE金額時間 UTC', 'MFE金額時間精度',
    '統計口徑', '計算單位', '統計對象', '樣本數', '勝', '負', '平', '勝率', '敗率', '平均獲利', '平均虧損', '盈虧比',
    '損益兩平勝率（含平手）', '損益兩平勝率（不含平手）', '期望值', '總損益', '估值筆數', '未含手續費筆數', '有滑價資料筆數',
    '來源交易日數', '重複抽樣筆數', '首次抽樣筆數', '首次抽樣交易日數', '首次抽樣期望值', 'R樣本數', '淨R期望值', '對照淨R期望值',
    'MAE有效樣本數', '平均MAE', '最大MAE', '平均MFE', '最大MFE', '平均回吐', '獲利單回吐樣本數', '獲利單平均回吐',
    '帳戶類別', '市場', '毛報酬率（%）', '淨報酬率（%）', '收盤資料', '交易筆數', '跨商品重複', '跨商品重複筆數',
    '跨商品揭露未知筆數', '曾在暖機圖出現', '暖機曝光筆數', '暖機曝光未知筆數',
    '未計入其他規則筆數', '成本下限倍數', '下單單位', '價差單位', '估值說明', '漲跌停為估算',
  ];

  function maskedTime(value, reveal) {
    if (typeof value !== 'string' || !value) return '';
    return reveal ? value : value.match(/T(\d\d:\d\d:\d\d)/)?.[1] ?? '';
  }

  function timePrecision(time, precision) {
    if (!time) return null;
    const labels = { tick: '逐筆（秒）', open: '開盤時刻', close: '分 K 收盤時刻', minute: '分鐘估計', auction: '收盤集合競價' };
    return Object.hasOwn(labels, precision) ? labels[precision] : '未記錄';
  }

  function reportCSV(report) {
    const cell = value => typeof value === 'string' && /^\s*[=+\-@]/.test(value) ? "'" + value : value ?? '';
    const rows = [];
    const add = line => rows.push(reportHeaders.map(header => cell(line[header])));
    const accountFields = data => ({ 幣別: data.currency, 帳戶類別: accountLabels[data.accountKey],
      市場: data.market === 'stock' ? '台股' : '期貨' });
    const toPercent = value => finite(value) ? rounded(value * 100, 10) : null;
    for (const account of Object.values(report.accounts)) {
      add({ 種類: '幣別帳戶', ...accountFields(account), 期初本金: account.capital, 餘額: account.balance,
        報酬率: account.returnRate, 總損益: account.total, 估值筆數: account.estimatedCount });
    }
    for (const group of report.groups) {
      const stock = group.market === 'stock';
      const each = stock ? '每張' : '每口';
      const eachPrice = stock ? '每張價差（元）' : '每口價格點';
      for (const [name, result, perContract] of [
        ['主要情境', group, false], ['主要情境', group.perContract, true],
        ['主要情境（對照樣本）', group.paired, false], ['另一情境（對照樣本）', group.alternate, false],
      ]) {
        if (name !== '主要情境' && !result.net.money.n) continue;
        for (const [basis, metrics] of [['毛', result.gross], ['淨', result.net]]) {
          const priceUnit = perContract ? eachPrice : stock ? '每筆等效價差（元）' : '合計契約點';
          for (const [field, label] of [['money', '金額'], ['points', priceUnit], ['returns', '報酬率（%）']]) {
            const stats = metrics[field];
            if (!stats) continue;
            const primary = result === group;
            const isReturn = field === 'returns';
            const display = isReturn ? toPercent : value => value;
            const mayShowExcursions = primary && basis === '淨' && !isReturn;
            const primaryMoney = mayShowExcursions && field === 'money';
            const fields = field === 'money' ? ['averageMoney', 'maxMoney'] : ['averagePoints', 'maxPoints'];
            const firstDraw = group.sampling.firstDraw[basis === '毛' ? 'gross' : 'net'][field];
            add({ 種類: '統計', 情境: name, ...accountFields(group), 商品: group.symbol, 進場方式: group.method,
              停損規則版本: group.version,
              統計口徑: basis, 計算單位: label, 統計對象: perContract ? each : '每筆', 樣本數: stats.n,
              交易筆數: perContract ? group.net.money.n : null,
              勝: stats.wins, 負: stats.losses, 平: stats.flats,
              毛損益口徑: basis === '毛' ? '已含滑價' : null,
              勝率: stats.winRate, 敗率: stats.lossRate, 平均獲利: display(stats.avgWin), 平均虧損: display(stats.avgLoss),
              盈虧比: stats.payoff, '損益兩平勝率（含平手）': stats.breakEvenIncludingFlats,
              '損益兩平勝率（不含平手）': stats.breakEven, 期望值: display(stats.expectancy), 總損益: isReturn ? null : stats.total,
              估值筆數: result.estimatedCount, 未含手續費筆數: primary ? group.missingFeeCount : null,
              滑價金額: primaryMoney ? group.slippageCost : null,
              有滑價資料筆數: primaryMoney ? group.slippageKnownCount : null,
              來源交易日數: primary ? group.sampling.dayCount : null, 重複抽樣筆數: primary ? group.sampling.repeatedCount : null,
              跨商品重複筆數: primary ? group.sampling.crossRepeatedCount : null,
              跨商品揭露未知筆數: primary ? group.sampling.unknownCrossCount : null,
              暖機曝光筆數: primary ? group.sampling.warmupCount : null,
              暖機曝光未知筆數: primary ? group.sampling.unknownWarmupCount : null,
              未計入其他規則筆數: primary ? group.otherRuleCount : null,
              首次抽樣筆數: primary ? firstDraw.n : null,
              首次抽樣交易日數: primary ? group.sampling.firstDrawDayCount : null,
              首次抽樣期望值: primary ? display(firstDraw.expectancy) : null,
              R樣本數: primaryMoney ? group.rExpectancy.n : null,
              淨R期望值: primaryMoney ? group.rExpectancy.conservative?.mean : null,
              對照淨R期望值: primaryMoney ? group.rExpectancy.optimistic?.mean : null,
              'MAE／MFE點數單位': mayShowExcursions && field === 'points' ? '等效' + eachPrice : null,
              MAE有效樣本數: mayShowExcursions ? group.excursions.n : null,
              平均MAE: mayShowExcursions ? group.excursions.mae[fields[0]] : null,
              最大MAE: mayShowExcursions ? group.excursions.mae[fields[1]] : null,
              平均MFE: mayShowExcursions ? group.excursions.mfe[fields[0]] : null,
              最大MFE: mayShowExcursions ? group.excursions.mfe[fields[1]] : null,
              平均回吐: mayShowExcursions ? group.excursions.giveback[fields[0]] : null,
              獲利單回吐樣本數: mayShowExcursions ? group.excursions.winningGiveback.n : null,
              獲利單平均回吐: mayShowExcursions ? group.excursions.winningGiveback[fields[0]] : null });
          }
        }
      }
    }
    for (const row of report.rows) {
      const r = row.record;
      const reveal = Boolean(r.day);
      const priceUnit = row.market === 'stock' ? '每張價差（元）' : '每口價格點';
      const detail = {
        情境: '主要情境', 交易日: r.day, 台北進場時刻: r.time, '記帳時間 UTC': reveal ? row.bookedAt : null,
        ...accountFields(row), 商品: row.symbol, 進場方式: r.method,
        方向: r.direction > 0 ? '做多' : row.market === 'stock' ? '先賣後買' : '做空',
        收盤資料: r.closeData === 'auction' ? '13:30 收盤集合競價' :
          r.closeData === 'last-bar' ? '最後可得分 K（缺收盤撮合）' : null,
        下單單位: unitOf(row.symbol),
        理由: r.reason, 停損規則版本: row.version, 順序不明: r.ambiguous ? '是' : r.ambiguous === false ? '否' : null,
        成本下限倍數: r.riskBasis?.mode === 'manual' ? 0 : r.riskBasis?.costFloor,
        跨商品重複: reveal ? r.crossRevealed === true ? '是' : r.crossRevealed === false ? '否' : '未知' : null,
        曾在暖機圖出現: reveal ? r.warmupRevealed === true ? '是' : r.warmupRevealed === false ? '否' : '未知' : null,
        價差單位: row.market === 'stock' ? '元' : '點',
        樣本: row.formal ? '正式' : isFormal(r) ? '尚無可入帳結果' : '試用',
        漲跌停為估算: r.limitsEstimated ? '是' : r.limitsEstimated === false ? '否' : null,
      };
      const amounts = data => {
        const { mae, mfe } = data.excursions ?? {};
        return {
          '進場時間 UTC': maskedTime(data.entryAt ?? r.entryAt, reveal),
          進場時間精度: timePrecision(data.entryAt ?? r.entryAt, data.entryPrecision),
          '出場或估值時間 UTC': maskedTime(data.exitAt, reveal), 估值: data.estimated ? '鎖死估值' : '',
          出場或估值時間精度: timePrecision(data.exitAt, data.exitPrecision),
          毛點數: data.grossPoints, 淨點數: data.netPoints, 毛損益: data.gross, 毛損益口徑: '已含滑價', 淨損益: data.net,
          '毛報酬率（%）': toPercent(data.grossReturn), '淨報酬率（%）': toPercent(data.netReturn),
          費稅: data.cost, 滑價金額: data.slippageCost,
          'MAE／MFE點數單位': data.excursions ? data.leg ? priceUnit :
            data.excursionBasis === 'trade-gross' ? '等效' + priceUnit :
              '價格點（舊口徑）' : null,
          MAE點數: mae?.points, 'MAE點數時間 UTC': maskedTime(mae?.at, reveal), MAE金額: mae?.money,
          MAE點數時間精度: timePrecision(mae?.at, mae?.precision),
          'MAE金額時間 UTC': maskedTime(mae?.moneyAt ?? mae?.at, reveal),
          MAE金額時間精度: timePrecision(mae?.moneyAt ?? mae?.at, mae?.moneyAt ? mae.moneyPrecision : mae?.precision),
          MFE點數: mfe?.points, 'MFE點數時間 UTC': maskedTime(mfe?.at, reveal), MFE金額: mfe?.money,
          MFE點數時間精度: timePrecision(mfe?.at, mfe?.precision),
          'MFE金額時間 UTC': maskedTime(mfe?.moneyAt ?? mfe?.at, reveal),
          MFE金額時間精度: timePrecision(mfe?.moneyAt ?? mfe?.at, mfe?.moneyAt ? mfe.moneyPrecision : mfe?.precision),
        };
      };
      const exportScenario = (data, name, balance) => {
        add({ ...detail, ...amounts(data), 種類: '操作', 情境: name, '口數／第幾口': data.legs.length,
          進場價: r.entry, 出場或估值價: data.exitPrice,
          出場原因: data.legs.map(leg => leg.reason).join('／'), 餘額: balance,
          估值說明: data.mark?.uncoveredShort ? '未含借券與強制回補費用' : null });
        data.legs.forEach((leg, index) => add({ ...detail, ...amounts(leg), 種類: '分口', 情境: name,
          '口數／第幾口': index + 1, 進場價: leg.entry, 出場或估值價: leg.exitPrice, 出場原因: leg.reason }));
      };
      exportScenario(row, '主要情境', row.balance);
      if (row.alternate && r.ambiguous) exportScenario(row.alternate, '另一情境', null);
    }
    return csvText([reportHeaders, ...rows]);
  }

  return { build, reportCSV, accountBalance };
})();

if (typeof module !== 'undefined') module.exports = Performance;
