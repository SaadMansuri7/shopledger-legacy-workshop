// Run with node --test from the repository root.
var test = require('node:test');
var assert = require('node:assert/strict');
var http = require('node:http');
var invoice = require('../lib/invoice');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');
var store = require('../lib/store');
var app = require('../server');

function dispatch(method, url, body) {
  var req = new http.IncomingMessage(null);
  req.method = method;
  req.url = url;
  req.body = body;

  // Exercise Express routing with a parsed body and capture its response in memory.
  return new Promise(function (resolve, reject) {
    var res = new http.ServerResponse(req);
    res.end = function (content) {
      resolve({ status: res.statusCode, body: String(content) });
    };
    app.handle(req, res, function (error) {
      reject(error || new Error('No response for ' + method + ' ' + url));
    });
  });
}

test('invoice and billing agree for an undiscounted order at the default GST rate', function () {
  var items = [{ name: 'Tea', hsn: '0902', price: 100, qty: 2 }];
  var billed = pricing.computeTotals(items, '');
  var order = { id: 1, items: items, total: billed.total };
  var figures = invoice.computeInvoiceFigures(order);

  assert.equal(billed.subtotal, 200);
  assert.equal(billed.tax, 36);
  assert.equal(billed.total, 236);
  assert.deepEqual(figures, {
    subtotal: 200,
    discount: 0,
    tax: 36,
    cgst: 18,
    sgst: 18,
    total: 236,
    rows: [{ name: 'Tea', sku: '-', hsn: '0902', qty: 2, price: 100, gstPercent: 18, line: 200, lineTax: 36 }]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice figures match the billed total and GST breakdown for a mixed-rate order with a capped coupon', function () {
  var order = {
    items: [
      { name: 'Rice', hsn: '1006', price: 1000, qty: 1 },
      { name: 'Butter', hsn: '0405', price: 500, qty: 2 }
    ],
    coupon: 'SAVE10',
    subtotal: 2000,
    discount: 150,
    tax: 157.25,
    total: 2007.25
  };
  var figures = invoice.computeInvoiceFigures(order);

  assert.deepEqual({
    subtotal: figures.subtotal,
    discount: figures.discount,
    tax: figures.tax,
    total: figures.total,
    cgst: figures.cgst,
    sgst: figures.sgst,
    lineGST: figures.rows.map(function (row) { return [row.gstPercent, row.lineTax]; })
  }, {
    subtotal: order.subtotal,
    discount: order.discount,
    tax: order.tax,
    total: order.total,
    cgst: 78.63,
    sgst: 78.62,
    lineGST: [[5, 46.25], [12, 111]]
  });
});

test('mixed HSN checkout and Khata charge match the printed SAVE10 invoice', async function (t) {
  var db = {
    nextOrderId: 1,
    orders: [],
    products: [
      { id: 1, name: 'Rice', hsn: '1006', price: 1000, stock: 10 },
      { id: 2, name: 'Butter', hsn: '0405', price: 500, stock: 10 }
    ],
    customers: [{ id: 1, name: 'Sample Customer', creditLimit: 3000 }]
  };
  t.mock.method(store, 'read', function () { return db; });
  t.mock.method(store, 'write', function (written) { assert.equal(written, db); });

  var checkout = {
    items: [{ id: 1, qty: 1 }, { id: 2, qty: 2 }],
    coupon: ' save10 ',
    paymentMode: 'khata',
    customerId: 1
  };
  var previewResponse = await dispatch('POST', '/api/pricing/preview', checkout);
  assert.equal(previewResponse.status, 200);
  var preview = JSON.parse(previewResponse.body).totals;
  assert.equal(preview.subtotal, 2000);
  assert.equal(preview.discount, 150);
  assert.equal(preview.taxable, 1850);
  assert.equal(preview.tax, 157.25);
  assert.equal(preview.cgst, 78.63);
  assert.equal(preview.sgst, 78.62);
  assert.equal(preview.total, 2007.25);
  assert.deepEqual(preview.lines, [
    { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 1000, discount: 75, taxable: 925, tax: 46.25, net: 971.25 },
    { id: 2, name: 'Butter', hsn: '0405', gstPercent: 12, gross: 1000, discount: 75, taxable: 925, tax: 111, net: 1036 }
  ]);

  var orderResponse = await dispatch('POST', '/api/orders', checkout);
  assert.equal(orderResponse.status, 201);
  var order = JSON.parse(orderResponse.body);
  assert.equal(order.coupon, 'SAVE10');
  assert.equal(order.subtotal, 2000);
  assert.equal(order.discount, 150);
  assert.equal(order.tax, 157.25);
  assert.equal(order.total, 2007.25);
  assert.deepEqual(order.items.map(function (item) { return [item.hsn, item.gstRate]; }), [
    ['1006', undefined], ['0405', undefined]
  ]);
  assert.equal(db.orders[0].total, 2007.25);
  assert.equal(db.customers[0].totalBilled, 2007.25);
  assert.equal(store.write.mock.callCount(), 1);

  var invoiceResponse = await dispatch('GET', '/orders/' + order.id + '/invoice');
  assert.equal(invoiceResponse.status, 200);
  var html = invoiceResponse.body;
  assert.match(html, /1006<\/td><td class="r">1<\/td><td class="r">₹1000\.00<\/td><td class="r">5%<\/td><td class="r">₹46\.25/);
  assert.match(html, /0405<\/td><td class="r">2<\/td><td class="r">₹500\.00<\/td><td class="r">12%<\/td><td class="r">₹111\.00/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹157\.25/);
  assert.match(html, /Coupon Discount \(SAVE10\)<\/td><td[^>]*>-₹150\.00/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  var reportResponse = await dispatch('GET', '/api/reports/gst-reconciliation');
  assert.equal(reportResponse.status, 200);
  assert.deepEqual(JSON.parse(reportResponse.body), {
    totalChecked: 1,
    mismatchCount: 0,
    totalDelta: 0,
    rows: [{
      orderId: order.id,
      date: order.date,
      customer: 'Sample Customer',
      coupon: 'SAVE10',
      ledgerSubtotal: 2000,
      ledgerDiscount: 150,
      ledgerTax: 157.25,
      ledgerTotal: 2007.25,
      invoiceDiscount: 150,
      invoiceTax: 157.25,
      invoiceTotal: 2007.25,
      delta: 0,
      matched: true
    }]
  });
});

test('a flat coupon reduces taxable value before GST at checkout and on the invoice', function () {
  var items = [{ price: 500, qty: 1 }];
  var billed = pricing.computeTotals(items, 'FLAT50');
  var figures = invoice.computeInvoiceFigures({ items: items, coupon: 'FLAT50' });

  assert.equal(billed.discount, 50);
  assert.equal(billed.taxable, 450);
  assert.equal(billed.tax, 81);
  assert.equal(billed.total, 531);
  assert.equal(figures.discount, 50);
  assert.equal(figures.tax, 81);
  assert.equal(figures.total, 531);
});

test('an invoice applies the checkout rules for coupon minimums and inactive coupons', function () {
  var items = [{ price: 100, qty: 1 }];
  var belowMinimum = invoice.computeInvoiceFigures({ items: items, coupon: 'FLAT50' });
  var expired = invoice.computeInvoiceFigures({ items: items, coupon: 'DIWALI20' });

  assert.equal(pricing.computeTotals(items, 'FLAT50').discount, 0);
  assert.equal(belowMinimum.discount, 0);
  assert.equal(belowMinimum.total, 118);
  assert.equal(pricing.computeTotals(items, 'DIWALI20').discount, 0);
  assert.equal(expired.discount, 0);
  assert.equal(expired.total, 118);
});

test('reprinting an invoice preserves the booked discount after the coupon is disabled', function () {
  var figures = invoice.computeInvoiceFigures({
    items: [{ price: 1000, qty: 1 }],
    coupon: 'DIWALI20',
    subtotal: 1000,
    discount: 200,
    tax: 144,
    total: 944
  });

  assert.equal(figures.discount, 200);
  assert.equal(figures.rows[0].lineTax, 144);
  assert.equal(figures.tax, 144);
  assert.equal(figures.total, 944);
});

test('the invoice handles explicit percentage, decimal, and zero GST rates like checkout', function () {
  var items = [
    { price: 1000, qty: 1, gstRate: 5 },
    { price: 1000, qty: 1, gstRate: 0.05 },
    { price: 1000, qty: 1, gstRate: 0 }
  ];
  var billed = pricing.computeTotals(items, '');
  var figures = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(billed.lines.map(function (line) { return [line.gstPercent, line.tax]; }), [[5, 50], [5, 50], [0, 0]]);
  assert.equal(billed.tax, 100);
  assert.equal(billed.total, 3100);
  assert.deepEqual(figures.rows.map(function (row) { return [row.gstPercent, row.lineTax]; }), [[5, 50], [5, 50], [0, 0]]);
  assert.equal(figures.tax, 100);
  assert.equal(figures.total, 3100);
});

test('reprinting an invoice preserves explicit GST rates stored as percentage strings', function () {
  var figures = invoice.computeInvoiceFigures({
    items: [{ price: 100, qty: 1, gstRate: '5' }, { price: 100, qty: 1, gstRate: '0' }],
    tax: 5,
    total: 205
  });

  assert.deepEqual(figures.rows.map(function (row) { return [row.gstPercent, row.lineTax]; }), [[5, 5], [0, 0]]);
  assert.equal(figures.tax, 5);
  assert.equal(figures.total, 205);
});

test('invoice GST sums individually rounded line taxes like checkout', function () {
  var items = [{ price: 0.08, qty: 1 }, { price: 0.08, qty: 1 }];
  var billed = pricing.computeTotals(items, '');
  var figures = invoice.computeInvoiceFigures({ items: items });

  assert.deepEqual(figures.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.equal(billed.tax, 0.02);
  assert.equal(billed.cgst, 0.01);
  assert.equal(billed.sgst, 0.01);
  assert.equal(billed.total, 0.18);
  assert.equal(figures.tax, 0.02);
  assert.equal(figures.cgst, 0.01);
  assert.equal(figures.sgst, 0.01);
  assert.equal(figures.total, 0.18);
});

test('CURRENT BEHAVIOUR: a GST-only discrepancy counts in reconciliation and leaves the invoice notice hidden', function () {
  var order = {
    id: 1,
    items: [{ price: 100, qty: 1 }],
    subtotal: 100,
    discount: 0,
    tax: 17.99,
    total: 118
  };
  var report = reports.getGstReconciliation({ orders: [order] });

  assert.equal(report.totalChecked, 1);
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 0);
  assert.equal(report.rows[0].ledgerTax, 17.99);
  assert.equal(report.rows[0].invoiceTax, 18);
  assert.equal(report.rows[0].delta, 0);
  assert.equal(report.rows[0].matched, false);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('reconciliation skips cancelled orders and sums absolute invoice total differences', function () {
  var items = [{ price: 100, qty: 1 }];
  var report = reports.getGstReconciliation({ orders: [
    { id: 1, items: items, subtotal: 100, discount: 0, tax: 18, total: 117.99 },
    { id: 2, items: items, subtotal: 100, discount: 0, tax: 18, total: 118.01, status: 'pending' },
    { id: 3, items: items, subtotal: 100, discount: 0, tax: 18, total: 118 },
    { id: 4, items: items, subtotal: 100, discount: 0, tax: 18, total: 99, status: 'cancelled' }
  ] });

  assert.equal(report.totalChecked, 3);
  assert.equal(report.mismatchCount, 2);
  assert.equal(report.totalDelta, 0.02);
  assert.deepEqual(report.rows.map(function (row) { return [row.orderId, row.delta, row.matched]; }), [
    [1, 0.01, false], [2, -0.01, false], [3, 0, true]
  ]);
});
