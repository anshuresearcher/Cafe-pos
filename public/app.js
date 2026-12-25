// ==========================================
// SLASH POS SYSTEM
// Table • Reservation • Orders • KOT • Payment
// Billing • Menu • Customers • Reports
// ==========================================

const API = "/api";
const POS_TIME_ZONE = "Asia/Kolkata";
function parsePOSDate(value) {
    if (value instanceof Date) return value;
    if (value === null || value === undefined || value === "") return new Date(NaN);
    const raw = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return new Date(`${raw}T12:00:00.000Z`);
    const utcWallClock = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw);
    return new Date(utcWallClock ? `${raw.replace(" ", "T")}Z` : raw);
}
function formatPOSDateTime(value = new Date()) {
    if (value === null || value === undefined || value === "") return "";
    const raw = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        const [, year, month, day] = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
        return `${day}/${month}/${year}`;
    }
    const date = parsePOSDate(value);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleString("en-IN", { timeZone: POS_TIME_ZONE });
}
function formatPOSTime(value) {
    const date = parsePOSDate(value);
    return Number.isNaN(date.getTime()) ? "" : date.toLocaleTimeString("en-IN", { timeZone: POS_TIME_ZONE, hour: "2-digit", minute: "2-digit" });
}
function getPOSDateKey(value = new Date()) {
    const raw = typeof value === "string" ? value.trim() : "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    const date = parsePOSDate(value);
    if (Number.isNaN(date.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: POS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
    const part = type => parts.find(item => item.type === type)?.value || "";
    return `${part("year")}-${part("month")}-${part("day")}`;
}
let authToken = "";
sessionStorage.removeItem("cafeAuthToken");
let currentUser = null;
let currentLicense = null;
let currentDevice = null;
let pendingBusinessLogoUrl = null;
let pendingBusinessLogoBlob = null;
let businessLogoChanged = false;
const LOGIN_BUSINESS_NAME_KEY = 'cafeLoginBusinessName';
function settingsLocalStorageKey(){return currentUser&&currentUser.business_id?"cafeAppSettings:"+Number(currentUser.business_id):"cafeAppSettings";}

let sessionExpiryTimer = null;
let sessionHeartbeatTimer = null;
let sessionHeartbeatListenerAttached = false;

function clearSessionExpiryTimer() {
    if (sessionExpiryTimer) {
        clearTimeout(sessionExpiryTimer);
        sessionExpiryTimer = null;
    }
}

function scheduleSessionExpiry(expiresAt) {
    clearSessionExpiryTimer();

    const expiry = Number(expiresAt);

    if (!Number.isFinite(expiry)) {
        return;
    }

    const remaining = expiry - Date.now();

    if (remaining <= 0) {
        handleAutomaticLogout();
        return;
    }

    sessionExpiryTimer = setTimeout(() => {
        handleAutomaticLogout();
    }, remaining + 250);
}

function handleAutomaticLogout(message = "Your session has expired. Please login again.") {
    clearSessionExpiryTimer();
    stopSessionHeartbeat();
    stopDashboardAutoRefresh();
    stopReservationAutoRefresh();
    stopPOSQrOrderAlerts?.();
    if (typeof stopQrTableServiceAlerts === "function") stopQrTableServiceAlerts();
    if (typeof stopRealtimeNotificationStream === "function") stopRealtimeNotificationStream();

    if (typeof stopKOTAlertPolling === "function") {
        stopKOTAlertPolling();
    }

    if (typeof stopCounterKOTPrintAgent === "function") stopCounterKOTPrintAgent();
    kotAlertInitialized = false;
    knownPendingKOTIds = new Set();

    authToken = "";
    currentUser = null;
    currentLicense = null;

    sessionStorage.removeItem("cafeAuthToken");

    const loginScreen = document.getElementById("loginScreen");

    if (loginScreen) {
        loginScreen.style.setProperty("display", "flex");
    }

    const password = document.getElementById("loginPassword");

    if (password) {
        password.value = "";
    }
    loginUserOptions = null;
    backToLoginUsers();

    if (message) {
        alert(message);
    }
}

let cart = [];
let cartItemCancellationReasons = [];
let orderType = "Takeaway";
let currentBillingPax = 1;
let currentBillingPOSModuleKey = "newOrder";
// Empty until settings are loaded. This lets the saved POS preference choose the
// first channel for a fresh billing session instead of silently keeping Takeaway.
let selectedPOSChannelKey = "";

let restaurantTables = [];
let currentOrders = [];
let tableViewOrders = [];
let selectedTableViewNumber = "";
let tableViewStatusFilter = "all";
let tableViewOrderRequestToken = 0;
let tableViewOrderMenuDismissListener = null;
let tableViewOrdersLoadError = false;
let tableViewAreaFilter = "all";
let dashboardAutoRefreshTimer = null;
let dashboardLastAutoRefreshAt = 0;
let currentMenu = [];
let menuCatalogCacheState = null;
let menuCatalogCacheRevision = 0;
let currentCustomers = [];
let currentReservations = [];
let reservationAutoRefreshTimer = null;
let billingAdjustments = [];
let billingOverrideBaseline = { discount: null, charge: null };
let billingDiscountReasonPromptContext = null;
let billingDiscountSelectionSnapshot = null;
let billingDiscountOverridePercent = null;
let billingDiscountOverrideEditorState = null;
let currentPayments = [];
let accessUsers = [];
let accessProfiles = [];
let accessCanManageProfiles = false;
let accessCanCreateProfiles = false;
let editingMenuItemId = null;
let menuOptionSets = [];
let menuOptionSetsLoaded = false;
let menuOptionSetsLoadPromise = null;
let menuOptionSetSelectionOrder = [];
let currentMenuImageData = null;
let pendingMenuImageBlob = null;
let menuImagePreviewUrl = null;
let menuImageWasCleared = false;
let editingAccessUserId = null;
let editingAccessProfileId = null;

const STARTER_PAYMENT_MODES = [
    { name: "Cash", isCash: true },
    { name: "UPI", isCash: false },
    { name: "Card", isCash: false }
];

const DEFAULT_NON_CHARGEABLE_REASONS = ["Complimentary", "Staff meal", "Customer recovery", "Promotion"];
function normalizeNonChargeableReasons(value) { return [...new Set((Array.isArray(value) ? value : []).map(reason => String(reason || "").trim().slice(0, 100)).filter(Boolean))].slice(0, 30); }
const DEFAULT_CANCELLATION_REASONS = ["Customer request", "Duplicate order", "Item unavailable", "Other"];
function normalizeCancellationReasons(value) { return [...new Set((Array.isArray(value) ? value : []).map(reason => String(reason || "").trim().slice(0, 120)).filter(Boolean))].slice(0, 30); }
const DEFAULT_DISCOUNT_REASONS = ["Promotion", "Loyalty reward", "Service recovery", "Staff discount", "Other"];
function normalizeDiscountReasons(value) { return [...new Set((Array.isArray(value) ? value : []).map(reason => String(reason || "").trim().slice(0, 120)).filter(Boolean))].slice(0, 30); }

let appSettings = {
    restaurantName: "SLASH POS", businessLegalName: "", address: "", phone: "", gstin: "", fssai: "",
    header: "Cafe Management System", footer: "Visit Again!\nThank you.",
    showInvoice: true, showCustomer: true, showCustomerPhone: true,
    showOrder: true, showOrderType: true, showTable: true, showTimestamp: true,
    showGST: true, showPayment: true, showQR: true, uppercaseItems: false, wrapItems: true,
    gstCalculationEnabled: true,
    paperWidth: "80", autoPrint: false, autoClose: true, currency: "₹", gstRate: 5,
    defaultPayment: STARTER_PAYMENT_MODES[0].name, paymentModes: STARTER_PAYMENT_MODES.map(mode => ({ ...mode })), orderPrefix: "ORD-", orderSequenceStart: 1, orderNumberPadding: 4,
    qrOrderPrefix: "QR-", qrOrderSequenceStart: 1, qrOrderNumberPadding: 4, invoicePrefix: "INV-", invoiceSequenceStart: 1, invoiceNumberPadding: 6,
    nonChargeableReasons: DEFAULT_NON_CHARGEABLE_REASONS.slice(),
    cancellationReasons: DEFAULT_CANCELLATION_REASONS.slice(),
    discountReasons: DEFAULT_DISCOUNT_REASONS.slice(),
    allowZeroAmount: false, roundTotals: false, totalRoundingMode: "none", logoUrl: "", upiId: "", receiptFont: "Arial", billPrintFontSize: 10, kotPrintFontSize: 12,
    printKitchenOnOrder: false, kotPrintMode: "never", printAllTicketsFromDevice: false, billCopies: 1, enableReceiptSound: false, openingTime: "09:00", closingTime: "23:00",
    defaultOrderType: "Takeaway", allowOrderNotes: true, showItemNotes: true, lowStockThreshold: 5,
    customerMessage: "Thank you for visiting!", enableNotifications: true, enableKOTSound: true, kotAlertInterval: 10,
    qrCleanTableNotification: true, qrCleanTableSound: true, qrCleanTableBuzzer: false,
    qrCallWaiterNotification: true, qrCallWaiterSound: true, qrCallWaiterBuzzer: false,
    sessionTimeout: 12, auditLog: false,
    uiDensity: "comfortable", accentLabel: "", largeBilling: false, kotEnabled: true, kotDisabledBehavior: "hide",
    customerInfoRequirements: {}, tableAreas: [], menuAccounts: [],
    posSalesChannels: [
        { key: "dine_in", label: "Dine", orderType: "Dine-in", qrMenu: false },
        { key: "takeaway", label: "Takeaway", orderType: "Takeaway", qrMenu: false },
        { key: "delivery", label: "Delivery", orderType: "Takeaway", qrMenu: false },
        { key: "online", label: "Slash", orderType: "Takeaway", qrMenu: true }
    ]
};
const DEFAULT_APP_SETTINGS = { ...appSettings };

let editingTableId = null;
let editingCustomerId = null;
let currentOrderForDetails = null;
let currentOpenOrderId = null;
let currentOpenOrderData = null;
window.currentOrdersTab = "open";
window.selectedOrderId = null;
let lastOrderDetailsRefreshAt = 0;


// ==========================================
// COMMON HELPERS
// ==========================================

function esc(value) {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

function formatItemOptionNames(options) {
    if (!Array.isArray(options)) return "";
    return options.flatMap(set => {
        const setName = String(set?.setName || "").trim();
        return (Array.isArray(set?.options) ? set.options : []).map(option => {
            const optionName = String(option?.name || "").trim();
            return optionName ? (setName ? `${setName}: ${optionName}` : optionName) : "";
        });
    }).filter(Boolean).join(", ");
}

function normalizeOrderBillItems(items, order = {}) {
    const source = Array.isArray(items) ? items : [];
    const isQrOrder = Boolean(order?.public_tracking_token) || String(order?.order_number || "").toUpperCase().startsWith("QR-");
    const normalized = source.map(item => {
        const quantity = Math.max(1, Number(item?.quantity ?? item?.qty ?? 1));
        const lineTotal = Number(item?.line_total ?? item?.total ?? 0);
        const sourcePrice = Number(item?.price ?? item?.unit_price ?? 0);
        const price = sourcePrice > 0 ? sourcePrice : (lineTotal > 0 ? lineTotal / quantity : sourcePrice);
        return {
            name: item?.name || item?.item_name || item?.product_name || "Item",
            price,
            quantity,
            unit: item?.unit || item?.measuring_unit || "ea",
            options: Array.isArray(item?.options) ? item.options : [],
            lineTotal,
            itemDiscountAmount: Math.max(0, Number(item?.itemDiscountAmount ?? item?.item_discount_amount ?? 0)),
            itemDiscountName: String(item?.itemDiscountName ?? item?.item_discount_name ?? ""),
            taxRate: Math.max(0, Number(item?.taxRate ?? item?.tax_rate ?? 0)),
            taxMode: String(item?.taxMode ?? item?.tax_mode ?? "exclusive").toLowerCase() === "inclusive" ? "inclusive" : "exclusive"
        };
    });
    if (isQrOrder && normalized.length === 1 && normalized[0].price === 0 && normalized[0].lineTotal === 0 && Number(order.total || 0) > 0) {
        normalized[0].price = (Number(order.subtotal || 0) + Number(order.gst || 0)) / normalized[0].quantity;
    }
    return normalized;
}

function formatBillTaxRate(value) {
    return Number(Number(value || 0).toFixed(2)).toString();
}

function buildTaxComponentsFromGroups(groups, totalTaxValue) {
    if (Number(totalTaxValue || 0) <= 0) return [];
    const groupRows = (Array.isArray(groups) ? groups : [])
        .map(group => ({ rate: Number(group?.rate || 0), base: Math.max(0, Number(group?.base || 0)) }))
        .filter(group => Number.isFinite(group.rate) && group.rate > 0 && Number.isFinite(group.base) && group.base > 0);
    if (!groupRows.length) return [];

    groupRows.forEach(group => {
        group.rawTaxCents = group.base * group.rate;
        group.taxCents = Math.round(group.rawTaxCents);
    });

    // Keep displayed components aligned with the order's GST total, including cent rounding.
    const targetTaxCents = Math.max(0, Math.round(Number(totalTaxValue || 0) * 100));
    let taxCentsDifference = targetTaxCents - groupRows.reduce((sum, group) => sum + group.taxCents, 0);
    if (taxCentsDifference) {
        const ranked = [...groupRows].sort((a, b) => (b.rawTaxCents - b.taxCents) - (a.rawTaxCents - a.taxCents));
        const direction = Math.sign(taxCentsDifference);
        for (let index = 0; taxCentsDifference !== 0 && ranked.length; index = (index + 1) % ranked.length) {
            const group = ranked[index];
            if (direction < 0 && group.taxCents <= 0) continue;
            group.taxCents += direction;
            taxCentsDifference -= direction;
        }
    }

    return groupRows.flatMap(group => {
        const cgstCents = Math.round(group.taxCents / 2);
        const sgstCents = group.taxCents - cgstCents;
        return [
            { component: "CGST", rate: group.rate / 2, taxableBase: group.base, taxAmount: cgstCents / 100 },
            { component: "SGST", rate: group.rate / 2, taxableBase: group.base, taxAmount: sgstCents / 100 }
        ];
    });
}

function buildBillTaxBreakdown(items, discountValue, totalTaxValue) {
    if (Number(totalTaxValue || 0) <= 0) return [];
    const groups = new Map();
    let orderSubtotal = 0;
    for (const item of Array.isArray(items) ? items : []) {
        const rate = Math.max(0, Number(item?.taxRate ?? item?.tax_rate ?? 0));
        const quantity = Math.max(0, Number(item?.quantity ?? item?.qty ?? 0));
        const price = Math.max(0, Number(item?.price ?? item?.unit_price ?? 0));
        if (!Number.isFinite(rate) || !Number.isFinite(quantity) || !Number.isFinite(price)) continue;
        const gross = price * quantity;
        const inclusive = String(item?.taxMode ?? item?.tax_mode ?? "exclusive").toLowerCase() === "inclusive";
        const taxableBase = inclusive ? gross / (1 + rate / 100) : gross;
        orderSubtotal += taxableBase;
        if (rate <= 0) continue;
        const key = rate.toFixed(4);
        groups.set(key, (groups.get(key) || 0) + taxableBase);
    }

    const groupRows = [...groups.entries()].map(([key, base]) => ({ rate: Number(key), base }));
    if (!groupRows.length || orderSubtotal <= 0) return [];

    const discount = Math.min(orderSubtotal, Math.max(0, Number(discountValue || 0)));
    const remainingFraction = Math.max(0, orderSubtotal - discount) / orderSubtotal;
    groupRows.forEach(group => {
        group.base *= remainingFraction;
    });
    return buildTaxComponentsFromGroups(groupRows, totalTaxValue);
}

function renderLiveTaxBreakdown(elementId, rows) {
    const container = document.getElementById(elementId);
    if (!container) return;
    const details = Array.isArray(rows) ? rows : [];
    container.innerHTML = details.map(row =>
        `<div><span>${esc(row.component)} ${esc(formatBillTaxRate(row.rate))}% on ${esc(money(row.taxableBase))}</span><strong>${esc(money(row.taxAmount))}</strong></div>`
    ).join("");
    container.style.display = details.length ? "grid" : "none";
}

function normalizePaymentModes(modes) {
    const source = Array.isArray(modes) ? modes : STARTER_PAYMENT_MODES;
    const seen = new Set();
    const normalized = source.map(mode => {
        const value = typeof mode === "string" ? { name: mode, isCash: mode.trim().toLowerCase() === "cash" } : mode;
        const name = String(value?.name || "").trim().slice(0, 40);
        const key = name.toLocaleLowerCase();
        if (!name || seen.has(key)) return null;
        seen.add(key);
        return { name, isCash: value?.isCash === true };
    }).filter(Boolean);
    return normalized.length ? normalized : STARTER_PAYMENT_MODES.map(mode => ({ ...mode }));
}

function isCashPaymentMethod(method) {
    return normalizePaymentModes(appSettings.paymentModes).some(mode => mode.name === method && mode.isCash);
}

function preferredPaymentMethod() {
    const modes = normalizePaymentModes(appSettings.paymentModes);
    return modes.find(mode => mode.name === appSettings.defaultPayment)?.name || modes[0].name;
}

function renderPaymentModeOptions() {
    appSettings.paymentModes = normalizePaymentModes(appSettings.paymentModes);
    const defaultSelect = document.getElementById("settingDefaultPayment");
    const expenseSelect = document.getElementById("expensePayment");
    const currentDefault = defaultSelect?.value || appSettings.defaultPayment;
    const currentExpense = expenseSelect?.value;
    const defaultMode = appSettings.paymentModes.find(mode => mode.name === currentDefault)?.name || appSettings.paymentModes[0].name;
    const expenseMode = appSettings.paymentModes.find(mode => mode.name === currentExpense)?.name || appSettings.paymentModes[0].name;
    const options = appSettings.paymentModes.map(mode => `<option value="${esc(mode.name)}">${esc(mode.name)}</option>`).join("");
    if (defaultSelect) {
        defaultSelect.innerHTML = options;
        defaultSelect.value = defaultMode;
    }
    if (expenseSelect) {
        expenseSelect.innerHTML = options;
        expenseSelect.value = expenseMode;
    }
    appSettings.defaultPayment = defaultMode;
}

function renderPaymentModeManager() {
    const list = document.getElementById("paymentModesList");
    if (!list) return;
    appSettings.paymentModes = normalizePaymentModes(appSettings.paymentModes);
    list.innerHTML = appSettings.paymentModes.map((mode, index) => `
        <div class="payment-mode-row">
            <strong>${esc(mode.name)}</strong>
            <label><input type="checkbox" ${mode.isCash ? "checked" : ""} onchange="setPaymentModeCash(${index}, this.checked)"> Cash handling</label>
            <button type="button" class="table-action-btn" onclick="removePaymentMode(${index})" ${appSettings.paymentModes.length <= 1 ? "disabled" : ""}>Remove</button>
        </div>`).join("");
    renderPaymentModeOptions();
}

function addPaymentMode() {
    const input = document.getElementById("newPaymentModeName");
    const name = String(input?.value || "").trim().slice(0, 40);
    if (!name) return alert("Enter a payment mode name.");
    if (normalizePaymentModes(appSettings.paymentModes).some(mode => mode.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
        return alert("That payment mode already exists.");
    }
    const isCash = document.getElementById("newPaymentModeCash")?.checked === true;
    appSettings.paymentModes = [...normalizePaymentModes(appSettings.paymentModes).map(mode => ({ ...mode, isCash: isCash ? false : mode.isCash })), { name, isCash }];
    if (input) input.value = "";
    const cashCheckbox = document.getElementById("newPaymentModeCash");
    if (cashCheckbox) cashCheckbox.checked = false;
    renderPaymentModeManager();
    renderPaymentMethods();
}

function removePaymentMode(index) {
    const modes = normalizePaymentModes(appSettings.paymentModes);
    if (modes.length <= 1) return alert("Keep at least one payment mode available.");
    modes.splice(index, 1);
    appSettings.paymentModes = modes;
    renderPaymentModeManager();
    renderPaymentMethods();
}

function setPaymentModeCash(index, checked) {
    appSettings.paymentModes = normalizePaymentModes(appSettings.paymentModes).map((mode, modeIndex) => ({
        ...mode,
        isCash: modeIndex === index ? checked : checked ? false : mode.isCash
    }));
    renderPaymentModeManager();
    renderPaymentMethods();
}

function renderPaymentMethods() {
    const container = document.getElementById("paymentMethods");
    if (!container) return;
    const modes = normalizePaymentModes(appSettings.paymentModes);
    container.innerHTML = modes.map(mode => `<button type="button" data-payment-method="${esc(mode.name)}" aria-pressed="${mode.name === selectedPaymentMethod ? "true" : "false"}" class="${mode.name === selectedPaymentMethod ? "selected" : ""}"><span class="payment-method-icon">${mode.isCash ? "💵" : "💳"}</span><span>${esc(mode.name)}</span></button>`).join("");
    container.querySelectorAll("[data-payment-method]").forEach(button => {
        button.addEventListener("click", () => selectPaymentMethod(button.dataset.paymentMethod));
    });
}


async function api(url, options = {}) {

    const response = await fetch(API + url, {

        headers: {
            "Content-Type": "application/json",
            ...(options.headers || {})
        },

        credentials: "include",
        ...options

    });

    const ordersServerTime = response.headers.get("X-Orders-Server-Time");
    if (ordersServerTime) window.__ordersServerTime = ordersServerTime;

    let data = {};

    try {
        data = await response.json();
    } catch (_) {
        // Response is not JSON
    }

    if (!response.ok) {
        if (response.status === 401 && currentUser) {
            handleAutomaticLogout(
                data.error || "Your session has expired or is no longer valid. Please login again."
            );
        }
        throw new Error(data.error || "Request failed");
    }

    const method = String(options.method || "GET").toUpperCase();
    const path = String(url || "").split("?")[0];
    const updatesMenuCatalog = method !== "GET" && (
        path === "/menu" || path === "/menu/categories" || path.startsWith("/menu/categories/") ||
        /^\/menu\/\d+(?:\/|$)/.test(path) || path === "/menu/import" || path === "/menu-option-sets" ||
        path.startsWith("/image-storage/menu/") || path.startsWith("/image-storage/category/")
    );
    if (updatesMenuCatalog) invalidateMenuCatalogCache();

    return data;
}

function menuCatalogStorageKey(businessId) {
    return `slashMenuCatalog:v1:${Number(businessId)}`;
}

function getMenuCatalogCacheState() {
    const businessId = Number(currentUser?.business_id || 0);
    if (!Number.isSafeInteger(businessId) || businessId <= 0) return null;
    if (menuCatalogCacheState?.businessId === businessId) return menuCatalogCacheState;

    const state = { businessId, items: null, categories: null, itemsPromise: null, categoriesPromise: null };
    try {
        const saved = JSON.parse(localStorage.getItem(menuCatalogStorageKey(businessId)) || "null");
        if (saved?.version === 1 && Number(saved.businessId) === businessId) {
            if (Array.isArray(saved.items)) state.items = saved.items;
            if (Array.isArray(saved.categories)) state.categories = saved.categories;
        }
    } catch (_) {}
    menuCatalogCacheState = state;
    return state;
}

function persistMenuCatalogCache(state) {
    if (!state || state !== menuCatalogCacheState) return;
    try {
        localStorage.setItem(menuCatalogStorageKey(state.businessId), JSON.stringify({
            version: 1,
            businessId: state.businessId,
            items: Array.isArray(state.items) ? state.items : null,
            categories: Array.isArray(state.categories) ? state.categories : null
        }));
    } catch (_) {}
}

function invalidateMenuCatalogCache() {
    menuCatalogCacheRevision += 1;
    const businessId = Number(currentUser?.business_id || 0);
    menuCatalogCacheState = Number.isSafeInteger(businessId) && businessId > 0
        ? { businessId, items: null, categories: null, itemsPromise: null, categoriesPromise: null }
        : null;
    if (Number.isSafeInteger(businessId) && businessId > 0) {
        try { localStorage.removeItem(menuCatalogStorageKey(businessId)); } catch (_) {}
    }
}

async function loadMenuItems() {
    const state = getMenuCatalogCacheState();
    if (!state) {
        const items = await api("/menu");
        currentMenu = Array.isArray(items) ? items : [];
        return currentMenu;
    }
    if (Array.isArray(state.items)) {
        currentMenu = state.items;
        return currentMenu;
    }
    if (state.itemsPromise) return state.itemsPromise;

    const revision = menuCatalogCacheRevision;
    state.itemsPromise = api("/menu").then(items => {
        const normalized = Array.isArray(items) ? items : [];
        if (state === menuCatalogCacheState && revision === menuCatalogCacheRevision) {
            state.items = normalized;
            persistMenuCatalogCache(state);
        }
        currentMenu = normalized;
        return normalized;
    }).finally(() => { state.itemsPromise = null; });
    return state.itemsPromise;
}

async function loadMenuCategoryData() {
    const state = getMenuCatalogCacheState();
    if (!state) {
        const categories = await api("/menu/categories");
        return Array.isArray(categories) ? categories : [];
    }
    if (Array.isArray(state.categories)) return state.categories;
    if (state.categoriesPromise) return state.categoriesPromise;

    const revision = menuCatalogCacheRevision;
    state.categoriesPromise = api("/menu/categories").then(categories => {
        const normalized = Array.isArray(categories) ? categories : [];
        if (state === menuCatalogCacheState && revision === menuCatalogCacheRevision) {
            state.categories = normalized;
            persistMenuCatalogCache(state);
        }
        return normalized;
    }).finally(() => { state.categoriesPromise = null; });
    return state.categoriesPromise;
}

async function apiWithTimeout(url, timeoutMs = 12000, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try { return await api(url, { ...options, signal: controller.signal }); }
    finally { clearTimeout(timeout); }
}

function releaseImagePreviewUrl(url) { if (url && String(url).startsWith("blob:")) URL.revokeObjectURL(url); }
function setImageUploadStatus(id, message, state = "") {
    const node = document.getElementById(id);
    if (!node) return;
    node.textContent = message || "";
    node.dataset.state = state;
}
async function optimizeImageForStorage(file, maxDimension, targetBytes = 250 * 1024, maxBytes = 2 * 1024 * 1024) {
    const allowed = ["image/jpeg", "image/png", "image/webp"];
    const supportedInput = Boolean(file && /^image\/(?:jpeg|png|webp|gif|bmp|avif|heic|heif|tiff?)$/i.test(file.type || ""));
    if (!supportedInput) throw new Error("Choose a supported photo such as JPEG, PNG, WebP, GIF or BMP.");
    if (file.size > 25 * 1024 * 1024) throw new Error("Choose an image smaller than 25 MB before compression.");
    let bitmap;
    try { bitmap = await createImageBitmap(file); }
    catch (_) { throw new Error("This browser could not read the image. Save it as JPEG, PNG or WebP and try again."); }
    try {
        if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 50000000) throw new Error("Choose an image with dimensions below 50 megapixels.");
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d", { alpha: true });
        if (!context) throw new Error("Image compression is unavailable in this browser.");
        const dimensions = [...new Set([maxDimension, Math.round(maxDimension * .8), Math.round(maxDimension * .64), Math.round(maxDimension * .5), Math.round(maxDimension * .38), 240])];
        let best = null;
        for (const bound of dimensions) {
            const scale = Math.min(1, bound / Math.max(bitmap.width, bitmap.height));
            canvas.width = Math.max(1, Math.round(bitmap.width * scale));
            canvas.height = Math.max(1, Math.round(bitmap.height * scale));
            context.clearRect(0, 0, canvas.width, canvas.height);
            context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            for (const mime of ["image/webp", "image/png", "image/jpeg"]) {
                if (mime === "image/jpeg") { context.fillStyle = "#fff"; context.fillRect(0, 0, canvas.width, canvas.height); context.drawImage(bitmap, 0, 0, canvas.width, canvas.height); }
                const qualities = mime === "image/png" ? [undefined] : [.86, .76, .66, .56, .46];
                for (const quality of qualities) {
                    const blob = await new Promise(resolve => canvas.toBlob(resolve, mime, quality));
                    if (!blob || !allowed.includes(blob.type)) continue;
                    if (!best || blob.size < best.size) best = blob;
                    if (blob.size <= targetBytes) return blob;
                }
            }
        }
        if (!best) throw new Error("This browser could not create a supported compressed image.");
        if (best.size > maxBytes) throw new Error(`Could not compress this image below ${(maxBytes / 1024).toFixed(0)} KB. Choose a smaller or simpler image.`);
        return best;
    } finally { bitmap.close?.(); }
}
function uploadManagedImage(entity, id, blob, statusId) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const target = entity === "logo" ? "/image-storage/logo" : `/image-storage/${encodeURIComponent(entity)}/${encodeURIComponent(id)}`;
        xhr.open("POST", API + target);
        xhr.withCredentials = true;
        xhr.setRequestHeader("Content-Type", blob.type);
        xhr.upload.onprogress = event => {
            if (event.lengthComputable) setImageUploadStatus(statusId, `Uploading image… ${Math.round(event.loaded / event.total * 100)}%`, "uploading");
            else setImageUploadStatus(statusId, "Uploading image…", "uploading");
        };
        xhr.onload = () => {
            let result = {};
            try { result = JSON.parse(xhr.responseText || "{}"); } catch (_) {}
            if (xhr.status >= 200 && xhr.status < 300) return resolve(result);
            if (xhr.status === 401 && currentUser) handleAutomaticLogout(result.error || "Your session has expired. Please log in again.");
            reject(new Error(result.error || `Image upload failed (${xhr.status || "network error"}).`));
        };
        xhr.onerror = () => reject(new Error("Could not reach the POS server to upload this image."));
        xhr.onabort = () => reject(new Error("Image upload was cancelled."));
        xhr.send(blob);
    });
}

function money(value) {
    const currency = appSettings?.currency || "₹";
    return currency + Number(value || 0).toFixed(2);
}


function setText(id, value) {

    const element = document.getElementById(id);

    if (element) {

        element.textContent = value;

    }

}


function getNumberValue(value, possibleKeys = []) {

    // Already a number
    if (typeof value === "number") {

        return value;

    }


    // Numeric string
    if (typeof value === "string") {

        const number = Number(value);

        if (Number.isFinite(number)) {

            return number;

        }

    }


    // PostgreSQL result object
    if (value && typeof value === "object") {

        for (const key of possibleKeys) {

            if (value[key] !== undefined) {

                const number = Number(value[key]);

                if (Number.isFinite(number)) {

                    return number;

                }

            }

        }

    }

    return 0;

}



// ==========================================
// LOGIN / SESSION / PERMISSIONS
// ==========================================
function hasLicenseAddon(addon){return String(currentLicense?.add_on||"").split(/[;,]/).map(value=>value.trim().toLowerCase()).includes(String(addon||"").toLowerCase());}
function hasPermission(moduleKey, action="view") {
    if (!currentUser) return false;
    if (currentUser.is_owner === true && currentUser.permissions_override === null) return true;
    return currentUser.permissions?.[`${moduleKey}.${action}`] === true;
}
function isPermissionEnabled(value){
    return value===true||value===1||["true","1"].includes(String(value||"").trim().toLowerCase());
}
function hasFeaturePermission(featureKey) {
    if (!currentUser) return false;
    if (currentUser.is_owner === true && currentUser.permissions_override === null) return true;
    const key = String(featureKey || "").startsWith("pos_feature.") ? String(featureKey) : accessFeaturePermissionKey(featureKey);
    return isPermissionEnabled(currentUser.permissions?.[key]);
}
function isAdminPOSUser(){
    return currentUser?.is_owner === true || String(currentUser?.profile_name || "").trim().toLocaleLowerCase() === "admin";
}
window.loginDeviceRegistered = false;
window.setLoginDeviceRegistrationState = function (registered) {
    window.loginDeviceRegistered = registered === true;
    const loading = document.getElementById("loginFlowLoading");
    if (loading) loading.style.display = "none";

    if (window.loginDeviceRegistered) {
        window.showLoginViewFromDeviceRegistration?.();
    } else {
        window.showDeviceRegistrationView?.();
    }
};

function showRegisterBusiness() {
    document.getElementById("loginCard")?.classList.add("registration-mode");
    document.getElementById("loginView")?.style.setProperty("display", "none");
    document.getElementById("deviceRegistrationView")?.style.setProperty("display", "none");
    document.getElementById("registerView")?.style.setProperty("display", "block");
    document.getElementById("registerError")?.replaceChildren();
    const backButton = document.getElementById("registerBusinessBackButton");
    if (backButton) backButton.textContent = window.loginDeviceRegistered === true ? "← Back to login" : "← Back to device registration";
}

function showLoginView() {
    if (window.loginDeviceRegistered !== true) {
        window.showDeviceRegistrationView?.();
        return;
    }
    document.getElementById("loginCard")?.classList.remove("registration-mode");
    document.getElementById("registerView")?.style.setProperty("display", "none");
    document.getElementById("loginView")?.style.setProperty("display", "block");
    loginUserOptions = null;
    backToLoginUsers();
}

async function registerBusiness(event) {
    event?.preventDefault();
    const payload = {
        businessName: document.getElementById("registerBusinessName")?.value.trim() || "",
        businessType: document.getElementById("registerBusinessType")?.value.trim() || "Cafe",
        ownerName: document.getElementById("registerOwnerName")?.value.trim() || "",
        phone: document.getElementById("registerPhone")?.value.trim() || "",
        email: document.getElementById("registerEmail")?.value.trim() || "",
        address: document.getElementById("registerAddress")?.value.trim() || "",
        city: document.getElementById("registerCity")?.value.trim() || "",
        state: document.getElementById("registerState")?.value.trim() || "",
        gstin: document.getElementById("registerGstin")?.value.trim() || "",
        currency: document.getElementById("registerCurrency")?.value.trim() || "₹",
        username: document.getElementById("registerUsername")?.value.trim() || "",
        password: document.getElementById("registerPassword")?.value || ""
    };
    const box=document.getElementById("registerError"); if(box) box.textContent="";
    try {
        const r=await fetch(API+"/public/register-business",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
        const data=await r.json().catch(()=>({})); if(!r.ok) throw new Error(data.error||"Registration failed");
        const usernameInput=document.getElementById("loginUsername");
        if(usernameInput)usernameInput.value=payload.username;
        const registrationKey=String(data.initialRegistrationKey||"").trim();
        if(registrationKey){
            window.loginDeviceRegistered=false;
            document.getElementById("loginCard")?.classList.remove("registration-mode");
            window.showDeviceRegistrationView?.();
            const keyInput=document.getElementById("deviceRegistrationKey");
            if(keyInput)keyInput.value=registrationKey;
            const message=document.getElementById("deviceRegistrationMessage");
            if(message){message.textContent=`${payload.businessName} is registered. Confirm this device to continue to sign in.`;message.className="device-registration-message success";}
        }else{
            alert("Business profile created successfully. Please register this device before signing in.");
            showLoginView();
        }
    } catch(e) { if(box) box.textContent=e.message; }
}

function renderLoginBusinessWelcome(name) {
    const wrapper = document.getElementById("loginBusinessWelcome");
    const nameElement = document.getElementById("loginBusinessName");
    const cleanName = String(name || "").trim();
    if (nameElement) nameElement.textContent = cleanName;
    if (wrapper) wrapper.hidden = !cleanName;
}
function cacheLoginBusinessName(name) {
    const cleanName = String(name || "").trim();
    if (!cleanName) return;
    localStorage.setItem(LOGIN_BUSINESS_NAME_KEY, cleanName);
    renderLoginBusinessWelcome(cleanName);
}
async function loadLoginBusinessWelcome() {
    loginUserOptions = null;
    backToLoginUsers();
    const cachedBusinessName = localStorage.getItem(LOGIN_BUSINESS_NAME_KEY) || "";
    try {
        const response = await fetch(API + "/public/device-business", { credentials: "same-origin" });
        if (!response.ok) throw new Error("Could not check device registration");
        const data = await response.json();
        const businessName = String(data.businessName || "").trim();
        if (businessName) {
            cacheLoginBusinessName(businessName);
        } else {
            localStorage.removeItem(LOGIN_BUSINESS_NAME_KEY);
            renderLoginBusinessWelcome("");
        }
        window.setLoginDeviceRegistrationState?.(Boolean(businessName));
        return Boolean(businessName);
    } catch (_) {
        renderLoginBusinessWelcome(cachedBusinessName);
        window.setLoginDeviceRegistrationState?.(Boolean(cachedBusinessName));
        return Boolean(cachedBusinessName);
    }
}
let loginUserOptions = null;
let switchUserOptions = null;
let selectedSwitchUser = null;
async function openLoginUserPicker() {
    const button = document.getElementById("loginSelectUserButton");
    const list = document.getElementById("loginUserList");
    const box = document.getElementById("loginError");
    if (!list) return;
    if (box) box.textContent = "";
    if (button) { button.disabled = true; button.textContent = "Loading users…"; }
    try {
        if (!Array.isArray(loginUserOptions)) {
            const response = await fetch(API + "/public/device-users", { credentials: "same-origin" });
            const data = await response.json().catch(() => ({}));
            if (!response.ok) throw new Error(data.error || "Could not load business users");
            loginUserOptions = Array.isArray(data.users) ? data.users : [];
        }
        list.replaceChildren();
        if (!loginUserOptions.length) {
            const empty = document.createElement("p");
            empty.className = "login-user-empty";
            empty.textContent = "No active users were found for this business.";
            list.appendChild(empty);
        } else {
            loginUserOptions.forEach(user => {
                const option = document.createElement("button");
                option.type = "button";
                option.className = "login-user-option";
                const copy = document.createElement("span");
                copy.className = "login-user-option-copy";
                const name = document.createElement("strong");
                name.textContent = String(user.displayName || user.username || "User");
                const detail = document.createElement("small");
                detail.textContent = [user.username, user.profileName].filter(Boolean).join(" · ");
                copy.append(name, detail);
                option.appendChild(copy);
                if (user.isBlocked) {
                    const badge = document.createElement("span");
                    badge.className = "login-user-blocked-badge";
                    badge.textContent = "Blocked";
                    option.appendChild(badge);
                }
                option.addEventListener("click", () => selectLoginUser(user));
                list.appendChild(option);
            });
        }
        if (button) button.hidden = true;
        list.hidden = false;
    } catch (error) {
        if (box) box.textContent = error.message || "Could not load business users";
        if (button) { button.hidden = false; button.textContent = "Select user"; }
        list.hidden = true;
    } finally {
        if (button) button.disabled = false;
    }
}
function selectLoginUser(user) {
    const username = String(user?.username || "").trim();
    if (!username) return;
    const usernameInput = document.getElementById("loginUsername");
    const password = document.getElementById("loginPassword");
    if (usernameInput) usernameInput.value = username;
    if (password) { password.value = ""; password.type = "password"; }
    const toggle = document.getElementById("toggleLoginPassword");
    if (toggle) { toggle.dataset.visible = "false"; toggle.setAttribute("aria-label", "Show password"); toggle.title = "Show password"; }
    const eye = toggle?.querySelector(".login-eye-icon");
    if (eye) eye.dataset.visible = "false";
    const selectedName = document.getElementById("loginSelectedUserName");
    if (selectedName) selectedName.textContent = String(user.displayName || username);
    document.getElementById("loginUserPicker")?.setAttribute("hidden", "");
    document.getElementById("loginSelectedUserPanel")?.removeAttribute("hidden");
    document.getElementById("loginPasswordStep")?.removeAttribute("hidden");
    const box = document.getElementById("loginError");
    if (box) box.textContent = "";
    password?.focus();
}
function backToLoginUsers() {
    const password = document.getElementById("loginPassword");
    if (password) { password.value = ""; password.type = "password"; }
    const usernameInput = document.getElementById("loginUsername");
    if (usernameInput) usernameInput.value = "";
    document.getElementById("loginSelectedUserPanel")?.setAttribute("hidden", "");
    document.getElementById("loginPasswordStep")?.setAttribute("hidden", "");
    document.getElementById("loginUserPicker")?.removeAttribute("hidden");
    const button = document.getElementById("loginSelectUserButton");
    const list = document.getElementById("loginUserList");
    if (button) { button.disabled = false; button.textContent = "Select user"; button.hidden = Array.isArray(loginUserOptions); }
    if (list) list.hidden = !Array.isArray(loginUserOptions);
    const box = document.getElementById("loginError");
    if (box) box.textContent = "";
}
function toggleLoginPasswordVisibility() {
    const input = document.getElementById("loginPassword");
    const button = document.getElementById("toggleLoginPassword");
    if (!input || !button) return;
    const visible = input.type === "password";
    input.type = visible ? "text" : "password";
    button.dataset.visible = String(visible);
    button.setAttribute("aria-label", visible ? "Hide password" : "Show password");
    button.title = visible ? "Hide password" : "Show password";
    button.querySelector(".login-eye-icon")?.setAttribute("data-visible", String(visible));
    input.focus();
}
async function loginUser(event) {
    event?.preventDefault();
    // Prime audio while the login submit is still a trusted user gesture;
    // waiting for the network response can make browsers block later alerts.
    primeKOTAlertAudio();
    const username=document.getElementById("loginUsername")?.value.trim()||"";
    const password=document.getElementById("loginPassword")?.value||"";
    const box=document.getElementById("loginError"); if(box) box.textContent="";
    if(!username){if(box)box.textContent="Select your user to continue.";return;}
    try{
        const r=await fetch(API+"/auth/login",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({username,password})});
        const data=await r.json().catch(()=>({})); if(!r.ok) throw new Error(data.error||"Login failed");
        authToken=""; currentUser=data.user; currentDevice=data.device||null; currentLicense=data.license||null; cacheLoginBusinessName(currentUser.business_name); sessionStorage.removeItem("cafeAuthToken");
        const fallbackSessionHours = Math.max(1, Number(appSettings.sessionTimeout || 12));
        scheduleSessionExpiry(data.expiresAt || (Date.now() + fallbackSessionHours * 60 * 60 * 1000));
        await startAuthenticatedApp(); if(currentUser?.business_name) showProfileToast("Welcome to " + currentUser.business_name + "!");
    }catch(e){if(box) box.textContent=e.message;}
}
async function logoutUser(){clearSessionExpiryTimer();stopSessionHeartbeat();stopDashboardAutoRefresh();stopReservationAutoRefresh();closeProfilePanel();stopKOTAlertPolling();stopCounterKOTPrintAgent();stopPOSQrOrderAlerts();stopQrTableServiceAlerts();stopRealtimeNotificationStream();kotAlertInitialized=false;knownPendingKOTIds=new Set();pendingKOTAlertSounds=0;pendingQrAlertSounds=0;try{await api("/auth/logout",{method:"POST"});}catch(_){} authToken="";currentUser=null;currentDevice=null;currentLicense=null;sessionStorage.removeItem("cafeAuthToken");const lp=document.getElementById("loginPassword"); if(lp) lp.value="";document.getElementById("loginScreen")?.style.setProperty("display","flex");loadLoginBusinessWelcome();}

function openSwitchUserDialog(){
    if(!currentUser)return;
    closeProfilePanel();
    const modal=document.getElementById("switchUserModal");
    const business=document.getElementById("switchUserBusinessName");
    const list=document.getElementById("switchUserList");
    const error=document.getElementById("switchUserError");
    if(!modal||!list)return;
    if(business)business.textContent=String(currentUser.business_name||"Current business");
    if(error){error.textContent="";error.hidden=true;}
    selectedSwitchUser=null;
    switchUserOptions=null;
    document.getElementById("switchUserPasswordStep")?.setAttribute("hidden","");
    document.getElementById("switchUserPickerStep")?.removeAttribute("hidden");
    const switchPasswordInput=document.getElementById("switchUserPassword");
    if(switchPasswordInput)switchPasswordInput.value="";
    list.replaceChildren();
    const loading=document.createElement("p");
    loading.className="switch-user-empty";
    loading.textContent="Loading users…";
    list.appendChild(loading);
    modal.style.display="flex";
    modal.setAttribute("aria-hidden","false");
    loadSwitchUserOptions();
}

async function loadSwitchUserOptions(){
    const list=document.getElementById("switchUserList");
    const error=document.getElementById("switchUserError");
    if(!list)return;
    try{
        const response=await fetch(API+"/public/device-users",{credentials:"same-origin"});
        const data=await response.json().catch(()=>({}));
        if(!response.ok)throw new Error(data.error||"Could not load users for this business.");
        const businessId=Number(currentUser?.business_id||0);
        switchUserOptions=(Array.isArray(data.users)?data.users:[]).filter(user=>
            !user?.business_id||Number(user.business_id)===businessId
        );
        list.replaceChildren();
        if(!switchUserOptions.length){
            const empty=document.createElement("p");
            empty.className="switch-user-empty";
            empty.textContent="No active users were found for this business.";
            list.appendChild(empty);
            return;
        }
        switchUserOptions.forEach(user=>{
            const username=String(user?.username||"").trim();
            if(!username)return;
            const option=document.createElement("button");
            option.type="button";
            option.className="switch-user-option";
            const copy=document.createElement("span");
            copy.className="switch-user-option-copy";
            const name=document.createElement("strong");
            name.textContent=String(user.displayName||username);
            const detail=document.createElement("small");
            detail.textContent=[username,user.profileName].filter(Boolean).join(" · ");
            copy.append(name,detail);
            option.appendChild(copy);
            if(user.isBlocked){
                const badge=document.createElement("span");
                badge.className="switch-user-blocked";
                badge.textContent="Blocked";
                option.appendChild(badge);
            }
            option.addEventListener("click",()=>selectSwitchUser(user));
            list.appendChild(option);
        });
    }catch(err){
        if(error){error.textContent=err.message||"Could not load business users.";error.hidden=false;}
        list.replaceChildren();
    }
}

function selectSwitchUser(user){
    const username=String(user?.username||"").trim();
    if(!username)return;
    selectedSwitchUser=user;
    const name=document.getElementById("switchUserSelectedName");
    if(name)name.textContent=String(user.displayName||username);
    const password=document.getElementById("switchUserPassword");
    if(password)password.value="";
    const error=document.getElementById("switchUserError");
    if(error){error.textContent="";error.hidden=true;}
    document.getElementById("switchUserPickerStep")?.setAttribute("hidden","");
    document.getElementById("switchUserPasswordStep")?.removeAttribute("hidden");
    password?.focus();
}

function backToSwitchUserPicker(){
    selectedSwitchUser=null;
    const password=document.getElementById("switchUserPassword");
    if(password)password.value="";
    document.getElementById("switchUserPasswordStep")?.setAttribute("hidden","");
    document.getElementById("switchUserPickerStep")?.removeAttribute("hidden");
    const error=document.getElementById("switchUserError");
    if(error){error.textContent="";error.hidden=true;}
}

function closeSwitchUserDialog(){
    const modal=document.getElementById("switchUserModal");
    if(modal){modal.style.display="none";modal.setAttribute("aria-hidden","true");}
    selectedSwitchUser=null;
    const password=document.getElementById("switchUserPassword");
    if(password)password.value="";
}

async function submitSwitchUser(event){
    event?.preventDefault();
    const username=String(selectedSwitchUser?.username||"").trim();
    const password=document.getElementById("switchUserPassword")?.value||"";
    const button=document.getElementById("switchUserConfirmButton");
    const error=document.getElementById("switchUserError");
    if(error){error.textContent="";error.hidden=true;}
    if(!username){if(error){error.textContent="Choose a user to continue.";error.hidden=false;}return;}
    if(!password){if(error){error.textContent="Enter this user’s password.";error.hidden=false;}return;}
    if((cart.length||currentOpenOrderId)&&!confirm("Switching users will clear the unsaved billing screen. Any order already saved will remain in the business. Continue?"))return;
    if(button){button.disabled=true;button.textContent="Switching…";}
    try{
        primeKOTAlertAudio();
        const response=await fetch(API+"/auth/login",{method:"POST",credentials:"include",headers:{"Content-Type":"application/json"},body:JSON.stringify({username,password})});
        const data=await response.json().catch(()=>({}));
        if(!response.ok)throw new Error(data.error||"Could not switch users.");
        const oldBusinessId=Number(currentUser?.business_id||0);
        const nextBusinessId=Number(data.user?.business_id||oldBusinessId);
        if(!data.user||nextBusinessId!==oldBusinessId)throw new Error("Choose an active user from the current business.");

        clearSessionExpiryTimer();
        stopSessionHeartbeat();
        stopDashboardAutoRefresh();
        stopReservationAutoRefresh();
        stopKOTAlertPolling();
        stopCounterKOTPrintAgent();
        stopPOSQrOrderAlerts();
        stopQrTableServiceAlerts();
        stopRealtimeNotificationStream();
        kotAlertInitialized=false;
        knownPendingKOTIds=new Set();
        pendingKOTAlertSounds=0;
        pendingQrAlertSounds=0;

        authToken="";
        currentUser=data.user;
        currentDevice=data.device||currentDevice||null;
        currentLicense=data.license||currentLicense||null;
        sessionStorage.removeItem("cafeAuthToken");
        cacheLoginBusinessName(currentUser.business_name);
        const fallbackSessionHours=Math.max(1,Number(appSettings.sessionTimeout||12));
        scheduleSessionExpiry(data.expiresAt||(Date.now()+fallbackSessionHours*60*60*1000));
        cart=[];
        cartItemCancellationReasons=[];
        currentOpenOrderId=null;
        currentOpenOrderData=null;
        currentOrderForDetails=null;
        window.selectedOrderId=null;
        clearNewOrderDraft();
        resetBillingOverrideFields();
        updateCart();
        closeSwitchUserDialog();
        await startAuthenticatedApp();
        const landingPage=hasPermission("dashboard","view")?"dashboard":hasPermission("orders","view")?"orders":hasPermission("new_order","view")?"new-order":hasPermission("kitchen","view")?"kitchen":null;
        if(landingPage)showPage(landingPage);
        showProfileToast("Switched to "+String(currentUser.display_name||currentUser.username)+".");
    }catch(err){
        if(error){error.textContent=err.message||"Could not switch users.";error.hidden=false;}
    }finally{
        if(button){button.disabled=false;button.textContent="Switch user";}
    }
}
async function checkSession(){try {
    const r = await api("/auth/me");

    currentUser = r.user;
    currentDevice = r.device || null;
    currentLicense = r.license || null;
    cacheLoginBusinessName(currentUser?.business_name);

    const fallbackSessionHours = Math.max(1, Number(appSettings.sessionTimeout || 12));
    scheduleSessionExpiry(r.expiresAt || (Date.now() + fallbackSessionHours * 60 * 60 * 1000));

    await startAuthenticatedApp();

    return true;

} catch (_) {
    clearSessionExpiryTimer();

    authToken = "";
    currentUser = null;
    currentLicense = null;

    sessionStorage.removeItem("cafeAuthToken");

    document.getElementById("loginScreen")
        ?.style.setProperty("display", "flex");

    return false;
}
}


function applyPermissionsToUI(){
    document.querySelectorAll(".nav-btn").forEach(function(btn){
        const text = btn.getAttribute("onclick") || "";
        const m = text.match(/showPage\('([^']+)'\)/);

        if(!m) return;

        const page = m[1];

        const mod =
            page === "new-order"
                ? "new_order"
                : (page === "kot-groups"
                    ? "kot_groups"
                    : (page === "table-qr-menu" ? "menu" : page));

        let visible = page === "kot-groups"
            ? (hasPermission("kot_groups", "view") || hasPermission("printer", "view"))
            : hasPermission(mod, "view");
        if (page === "table-qr-menu") visible = visible && hasLicenseAddon("Table QR");
        if (page === "marketing") visible = visible && hasLicenseAddon("Marketing");

        if (page === "kitchen" && appSettings.kotEnabled === false && appSettings.kotDisabledBehavior === "hide") visible = false;
        if (page === "kot-groups") {
            const kotGroupsCard = document.getElementById("kotGroupsModuleCard");
            const printerCard = document.getElementById("printerModuleCard");
            const kotGroupsHidden = appSettings.kotEnabled === false && appSettings.kotDisabledBehavior === "hide";
            if (kotGroupsCard) kotGroupsCard.hidden = !hasPermission("kot_groups", "view") || kotGroupsHidden;
            if (printerCard) printerCard.hidden = !hasPermission("printer", "view");
            if (visible && kotGroupsHidden && !hasPermission("printer", "view")) visible = false;
        }

        btn.style.display = visible ? "" : "none";
    });

    document.querySelectorAll(".billing-flow-link[data-pos-flow-page]").forEach(button=>{
        const module=button.dataset.posFlowPage==="new-order"?"new_order":button.dataset.posFlowPage==="table-view"?"tables":"orders";
        button.hidden=!hasPermission(module,"view");
    });

    const billingKotButton=document.getElementById("billingKotBtn");
    if(billingKotButton){
        const unavailable=appSettings.kotEnabled===false||!hasPermission("kitchen","print");
        billingKotButton.hidden=false;
        billingKotButton.title=appSettings.kotEnabled===false?"KOT is disabled in Settings.":unavailable?"KOT print permission is required.":"Print KOT manually";
    }

    const loyaltySection = document.getElementById("loyalty");
    const loyaltyCard = document.getElementById("marketingLoyaltyFeatureCard");
    const canViewLoyalty = hasPermission("loyalty", "view");
    if (loyaltySection && !canViewLoyalty) loyaltySection.hidden = true;
    if (loyaltyCard) loyaltyCard.hidden = !canViewLoyalty;

    document.querySelectorAll("[data-export-module]").forEach(function(button){
        button.hidden = !hasPermission(button.dataset.exportModule, "export");
    });

    const label = document.getElementById("sessionUserLabel");

    if(label && currentUser){
        const businessName = currentUser.business_name || "Slash POS";
        const userName = currentUser.display_name || "User";
        const role = currentUser.profile_name || "No Profile";

        label.textContent = `${businessName} · ${userName} · ${role}`;

        const headerTitle = document.querySelector(".header h1");

        if(headerTitle){
            headerTitle.textContent = businessName;
        }

        document.title = `${businessName} · Slash POS`;
    }

    updateProfilePanelInfo();
}

// ==========================================
// PROFILE AVATAR / SLIDE-OUT PANEL
// ==========================================

function updateProfilePanelInfo(){
    if(!currentUser) return;

    const initial=
        (currentUser.display_name||"U")
        .trim()
        .charAt(0)
        .toUpperCase()||"U";

    const nameEl=document.getElementById("profilePanelName");
    const roleEl=document.getElementById("profilePanelRole");
    const avatarInitial=document.getElementById("profileAvatarInitial");
    const panelInitial=document.getElementById("profilePanelInitial");

    if(nameEl){
        nameEl.textContent=
            currentUser.display_name||"User";
    }

    if(roleEl){
        roleEl.textContent=
            `${currentUser.business_name||"Cafe"} · ${currentUser.profile_name||"No Profile"}`;
    }

    if(avatarInitial){
        avatarInitial.textContent=initial;
    }

    if(panelInitial){
        panelInitial.textContent=initial;
    }

}

function toggleProfilePanel(){
    const panel=document.getElementById("profilePanel");
    const buttons=document.querySelectorAll("#profileAvatarBtn");
    if(!panel) return;
    const isOpen=panel.classList.contains("open");
    if(isOpen){ closeProfilePanel(); } else {
        panel.classList.add("open");
        buttons.forEach(btn=>btn.setAttribute("aria-expanded","true"));
        document.addEventListener("click",handleProfilePanelOutsideClick,true);
        document.addEventListener("keydown",handleProfilePanelEscape);
    }
}

function closeProfilePanel(){
    const panel=document.getElementById("profilePanel");
    panel?.classList.remove("open");
    document.querySelectorAll("#profileAvatarBtn").forEach(btn=>btn.setAttribute("aria-expanded","false"));
    document.removeEventListener("click",handleProfilePanelOutsideClick,true);
    document.removeEventListener("keydown",handleProfilePanelEscape);
}

function handleProfilePanelOutsideClick(e){
    const widget=document.querySelector(".profile-widget");
    if(widget && widget.contains(e.target)) return;
    closeProfilePanel();
}

function handleProfilePanelEscape(e){
    if(e.key==="Escape") closeProfilePanel();
}

function handleModuleDrawerOutsideClick(event){
    if(!document.body.classList.contains("billing-nav-open")) return;
    const drawer=document.querySelector(".app-module-nav");
    const toggle=document.querySelector(".billing-menu-toggle");
    if(drawer?.contains(event.target) || toggle?.contains(event.target)) return;
    document.body.classList.remove("billing-nav-open");
}
document.addEventListener("click",handleModuleDrawerOutsideClick);

function profileAction(action){
    closeProfilePanel();
    switch(action){
        case "notification": showProfileToast("🔔 Test notification sent."); break;
        case "sync": syncPOSData(); break;
        case "whats-new": showProfileToast("✨ You're on the latest version of Slash."); break;
        case "change-business": showBusinessProfileDialog(); break;
        case "about": openBusinessAboutDialog(); break;
    }
}
let posSyncInProgress=false;
async function syncPOSData(){
    if(posSyncInProgress)return;
    posSyncInProgress=true;
    invalidateMenuCatalogCache();
    window.__ordersForceFullRefresh=true;
    const startedAt=Date.now();
    const activePage=document.querySelector(".page.active-page");
    const scrollPosition={x:window.scrollX,y:window.scrollY,pageTop:activePage?.scrollTop||0};
    let overlay=document.getElementById("posSyncOverlay");
    if(!overlay){
        overlay=document.createElement("div");
        overlay.id="posSyncOverlay";
        overlay.className="pos-sync-overlay";
        overlay.setAttribute("role","status");
        overlay.setAttribute("aria-live","polite");
        document.body.appendChild(overlay);
    }
    overlay.innerHTML='<div class="pos-sync-card"><span class="pos-sync-spinner" aria-hidden="true"></span><strong>Refreshing your POS</strong><span id="posSyncStatus">Getting the latest data…</span><div class="pos-sync-progress"><i id="posSyncProgressBar"></i></div></div>';
    overlay.classList.add("active");
    document.body.classList.add("pos-syncing");

    const jobs=[{label:"Settings",run:loadSettings}];
    if(hasPermission("new_order","view")||hasPermission("menu","view"))jobs.push({label:"Menu",run:loadMenu});
    if(hasPermission("customers","view"))jobs.push({label:"Customers",run:loadCustomers});
    if(hasPermission("tables","view")||hasPermission("new_order","view"))jobs.push({label:"Tables",run:loadTables});
    if(hasPermission("orders","view"))jobs.push({label:"Orders",run:()=>updateOrdersTable(true,true)});
    if(hasPermission("kitchen","view"))jobs.push({label:"Kitchen",run:()=>loadKOT(false)});
    if(hasPermission("reservations","view"))jobs.push({label:"Reservations",run:loadReservations});
    if(hasPermission("new_order","view")){
        jobs.push({label:"Discounts and charges",run:loadBillingAdjustments});
        jobs.push({label:"Marketing deals",run:loadMarketingDeals});
    }
    if(hasPermission("dashboard","view")||hasPermission("dashboard"))jobs.push({label:"Dashboard",run:updateDashboard});
    const pageId=activePage?.id||"";
    if(pageId==="menu"&&hasPermission("menu","view"))jobs.push({label:"Menu setup",run:loadMenuManagement});
    if(pageId==="kot-groups"&&hasPermission("kot_groups","view"))jobs.push({label:"KOT groups",run:loadKOTGroups});
    if(pageId==="payments"&&hasPermission("payments","view"))jobs.push({label:"Payments",run:loadPayments});
    if(pageId==="reports")jobs.push({label:"Reports",run:async()=>{await loadReports();await loadSalesAuditReport();await loadOrderCategoryReports();}});
    if(pageId==="advanced-reports"&&hasPermission("advanced_reports","view"))jobs.push({label:"Advanced reports",run:loadAdvancedReports});
    if(pageId==="kot-groups"&&hasPermission("printer","view"))jobs.push({label:"Printers",run:loadPrinters});
    if(pageId==="expenses"&&hasPermission("expenses","view"))jobs.push({label:"Expenses",run:loadExpenses});

    let completed=0,failed=0;
    const status=document.getElementById("posSyncStatus");
    const progress=document.getElementById("posSyncProgressBar");
    const updateProgress=()=>{
        const percent=Math.round(completed/jobs.length*100);
        if(progress)progress.style.width=percent+"%";
        if(status)status.textContent=completed<jobs.length?`Refreshing ${jobs[Math.min(completed,jobs.length-1)]?.label||"POS data"}… ${completed}/${jobs.length}`:"Finishing refresh…";
    };
    updateProgress();
    try{
        let settingsOk=true;
        try{await jobs[0].run();}catch(error){settingsOk=false;console.warn("POS sync failed for Settings:",error.message);}
        completed=1;
        updateProgress();
        const outcomes=[settingsOk,...await Promise.all(jobs.slice(1).map(async job=>{
            try{await job.run();return true;}
            catch(error){console.warn(`POS sync failed for ${job.label}:`,error.message);return false;}
            finally{completed++;updateProgress();}
        }))];
        failed=outcomes.filter(ok=>!ok).length;
        await new Promise(resolve=>setTimeout(resolve,Math.max(0,420-(Date.now()-startedAt))));
        if(activePage&&activePage.isConnected)activePage.scrollTop=scrollPosition.pageTop;
        window.scrollTo(scrollPosition.x,scrollPosition.y);
        overlay.classList.remove("active");
        document.body.classList.remove("pos-syncing");
        showProfileToast(failed?`POS refreshed with ${failed} section${failed===1?"":"s"} unavailable.`:"✓ POS data refreshed.",true);
    }finally{
        posSyncInProgress=false;
        overlay.classList.remove("active");
        document.body.classList.remove("pos-syncing");
    }
}
function showProfileToast(message, centered=false){
    let toast=document.getElementById("profileToast");
    if(!toast){
        toast=document.createElement("div");
        toast.id="profileToast";
        toast.className="profile-toast";
        document.body.appendChild(toast);
    }
    toast.textContent=message;
    toast.classList.toggle("centered",centered===true);
    toast.classList.add("show");
    clearTimeout(toast._hideTimer);
    const duration=Math.min(6500,Math.max(2600,1800+String(message??"").length*28));
    toast._hideTimer=setTimeout(function(){ toast.classList.remove("show"); },duration);
}

// Keep all legacy module alerts in the same bottom-center toast as save confirmations.
const nativeBrowserAlert = window.alert.bind(window);
window.alert = function(message){
    if(!document.body){nativeBrowserAlert(message);return;}
    showProfileToast(String(message??""),true);
};

function setAboutText(id, value) {
    const element = document.getElementById(id);
    if (element) element.textContent = String(value || "—");
}
function openBusinessAboutDialog() {
    if (!currentUser) return showProfileToast("Sign in to view business information.");
    const branch = [currentUser.business_code, currentUser.city].filter(Boolean).join(" · ") || currentUser.business_name;
    setAboutText("aboutBranch", branch);
    setAboutText("aboutBusinessType", currentUser.business_type || "Cafe");
    setAboutText("aboutDevice", currentDevice ? [currentDevice.device_name, currentDevice.device_type].filter(Boolean).join(" · ") : "—");
    const modal = document.getElementById("businessAboutModal");
    if (modal) modal.style.display = "flex";
}
function closeBusinessAbout() {
    const modal = document.getElementById("businessAboutModal");
    if (modal) modal.style.display = "none";
}
function showBusinessProfileDialog() {
    if (!currentUser?.business_name) { showProfileToast("No business profile found."); return; }
    const lines = [
        `Business: ${currentUser.business_name}`,
        `Type: ${currentUser.business_type || "Cafe"}`,
        `Owner: ${currentUser.owner_name || currentUser.display_name || ""}`,
        `Phone: ${currentUser.business_phone || "-"}`,
        `Email: ${currentUser.business_email || "-"}`,
        `Location: ${[currentUser.city,currentUser.state].filter(Boolean).join(", ") || "-"}`
    ];
    alert(lines.join("\\n"));
}

function stopSessionHeartbeat(){
    if(sessionHeartbeatTimer){clearInterval(sessionHeartbeatTimer);sessionHeartbeatTimer=null;}
}
function verifySessionHeartbeat(){
    if(!currentUser||document.visibilityState!=="visible")return;
    apiWithTimeout("/auth/heartbeat",12000).catch(error=>{if(currentUser)console.warn("Session check failed:",error.message);});
}
function startSessionHeartbeat(){
    stopSessionHeartbeat();
    verifySessionHeartbeat();
    sessionHeartbeatTimer=setInterval(verifySessionHeartbeat,60000);
    if(!sessionHeartbeatListenerAttached){
        document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible")verifySessionHeartbeat();});
        sessionHeartbeatListenerAttached=true;
    }
}
async function startAuthenticatedApp(){
    document.getElementById("loginScreen")?.style.setProperty("display","none");
    applyPermissionsToUI();
    await loadSettings();
    startSessionHeartbeat();
    startReservationAutoRefresh();
    startDashboardAutoRefresh();
    // The Dashboard is active by default on sign-in, so its normal showPage hook
    // does not run until the user navigates away and returns. Load its insights
    // here as well so the first Dashboard view is complete.
    if (document.getElementById("dashboard")?.classList.contains("active-page") && hasPermission("dashboard", "view")) {
        loadQrFeedbackDashboard();
        loadQrMenuAnalyticsDashboard();
    }
    setupDesktopOrderNotifications();
    startPOSQrOrderAlerts();
    startQrTableServiceAlerts();
    startCounterKOTPrintAgent();
    stopKOTAlertPolling();
    kotAlertInitialized=false;
    knownPendingKOTIds=new Set();
    if (hasPermission("dashboard")) updateDashboard().catch(error=>console.warn("Dashboard refresh failed:",error.message));
    updateCart();
    setOrderType("Takeaway");
    startKOTAlertPolling();
}

// ==========================================
// NAVIGATION
// ==========================================

function showPage(pageName) {
    if (pageName === "loyalty") pageName = "marketing";

    if (pageName === "kitchen" && appSettings.kotEnabled === false && appSettings.kotDisabledBehavior === "hide") return;
    if (pageName === "kot-groups" && appSettings.kotEnabled === false && appSettings.kotDisabledBehavior === "hide" && !hasPermission("printer", "view")) return;

    if (pageName === "table-qr-menu" && !hasLicenseAddon("Table QR")) { alert("Table QR is a paid add-on. Contact support to activate it."); return; }
    if (pageName === "marketing" && !hasLicenseAddon("Marketing")) { alert("Marketing is a paid add-on. Contact support to activate it."); return; }

    const permissionModule = pageName === "new-order" ? "new_order" : (pageName === "table-view" ? "tables" : ((pageName === "table-qr-menu" || pageName === "menu") ? "menu" : (pageName === "kot-groups" ? "kot_groups" : (pageName === "advanced-reports" ? "advanced_reports" : pageName))));
    const canOpenModule = pageName === "kot-groups"
        ? (hasPermission("kot_groups", "view") || hasPermission("printer", "view"))
        : hasPermission(permissionModule, "view");
    if (!currentUser || !canOpenModule) {
        if (currentUser) alert("You do not have permission to open this module.");
        return;
    }

    const activePage = document.querySelector(".page.active-page");
    if (pageName === "table-view") {
        currentBillingPOSModuleKey = "tableView";
        selectedPOSChannelKey = getPOSChannelPreferences().tableView.defaultChannel;
        setOrderType("Dine-in", true);
    }
    if (pageName === "new-order" && activePage?.id !== "new-order" && !currentOpenOrderId) {
        const enteringFromSelectedTable = activePage?.id === "table-view" && Boolean(document.getElementById("tableNumber")?.value);
        currentBillingPOSModuleKey = enteringFromSelectedTable ? "tableView" : "newOrder";
        if (enteringFromSelectedTable) {
            selectedPOSChannelKey = getPOSChannelPreferences().tableView.defaultChannel;
            setOrderType("Dine-in", true);
        } else {
            const defaultChannelKey = getPOSChannelPreferences().newOrder.defaultChannel;
            const defaultChannel = getSaleChannel(defaultChannelKey);
            selectedPOSChannelKey = defaultChannelKey;
            setOrderType(defaultChannel?.orderType || "Takeaway", true);
        }
    }
    if (activePage?.id === "new-order" && pageName !== "new-order") {
        closePayment();
        if (completingOrder) clearNewOrderDraftAfterPayment = true;
        else clearNewOrderDraft();
    }

    if (pageName !== "new-order") {
        closeBillingCustomerPanel();
        const billModal = document.getElementById("billModal");
        if (billModal?.classList.contains("bill-preview-sidecar") ||
            billModal?.classList.contains("bill-preview-clean")) closeBillModal();
    }

    // Hide all pages
    document
        .querySelectorAll(".page")
        .forEach(function(page) {

            page.classList.remove("active-page");

        });


    // Show selected page
    const selectedPage =
        document.getElementById(pageName);

    if (selectedPage) {

        selectedPage.classList.add(
            "active-page"
        );

    }

    if (pageName === "new-order" && isBillingCustomerInfoRequired()) openBillingCustomerPanel();

    document.querySelectorAll(".billing-flow-link[data-pos-flow-page]").forEach(button => {
        const isActive = button.dataset.posFlowPage === pageName;
        button.classList.toggle("active", isActive);
        if (isActive) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
    });

    if (pageName === "menu") showMenuModuleView("overview");
    if (pageName === "settings") showSettingsFeature("");
    if (pageName === "kot-groups") showKOTGroupsView("overview");
    if (pageName === "advanced-reports") showAdvancedReportsView("overview");

    // Keep the shared business summary and order shortcut on the dashboard.
    const isDashboardPage = pageName === "dashboard";
    const headerBusinessInfo = document.querySelector(".header .header-business-info");
    if (headerBusinessInfo) headerBusinessInfo.style.display = isDashboardPage ? "" : "none";

    const newOrderHeaderBtn = document.querySelector(".header .new-order-btn");
    if (newOrderHeaderBtn) {
        newOrderHeaderBtn.style.display = isDashboardPage ? "" : "none";
    }


    // Remove active from navigation buttons
    document
        .querySelectorAll(".nav-btn")
        .forEach(function(button) {

            button.classList.remove("active");

        });


    // Find matching navigation button
    const activeButton =
        [...document.querySelectorAll(".nav-btn")]
            .find(function(button) {

                const onclick =
                    button.getAttribute("onclick") || "";

                return onclick.includes(
                    `'${pageName}'`
                );

            });


    if (activeButton) {

        activeButton.classList.add("active");

    }


    // Load page data
    if (pageName === "dashboard") {

        updateDashboard();

    }


    if (pageName === "new-order") {

        loadTables();
        loadMenu();

    }


    if (pageName === "orders") {

        updateOrdersTable();

    }


    if (pageName === "reservations") {

        loadTables();
        loadReservations();
    }


    if (pageName === "kitchen") {

        loadKOT();

    }

    if (pageName === "kot-groups") {
        if (hasPermission("kot_groups", "view") && !(appSettings.kotEnabled === false && appSettings.kotDisabledBehavior === "hide")) loadKOTGroups();
        if (hasPermission("printer", "view")) loadPrinters();
    }


    if (pageName === "menu") {

        loadMenuManagement();

    }

    if (pageName === "table-qr-menu") {

        loadTableQrMenuModule();

    }


    if (pageName === "customers") {

        loadCustomers();

    }


    if (pageName === "payments") {

        loadPayments();

    }


    if (pageName === "tables" || pageName === "table-view") {
        loadTables();
    }


    if (pageName === "reports") {

        loadReports();
        loadSalesAuditReport();

    }

    if (pageName === "settings") {

        loadSettings();
        loadBillingAdjustmentMaster();

    }

    if (pageName === "access") {

        loadAccess();

    }

}

// Module cards keep large feature areas focused while reusing the existing forms and data.
const SETTINGS_FEATURES = [
    { key: "payment-modes", title: "Payment Modes", icon: "💳", description: "Create and manage the ways customers can pay." },
    { key: "restaurant-profile", title: "Restaurant Profile", icon: "🏪", description: "Set your business name, address, phone and GSTIN." },
    { key: "bill-template", title: "Bill Template", icon: "🧾", description: "Choose the information and message printed on bills." },
    { key: "thermal-printer", title: "Thermal Printer", icon: "🖨️", description: "Configure paper width and automatic printing." },
    { key: "gst", title: "GST", icon: "％", description: "Enable or disable GST calculation on orders." },
    { key: "general-currency", title: "General / Currency", icon: "💱", description: "Set currency and the default GST rate." },
    { key: "pos-preferences", title: "POS Preferences", icon: "🧭", description: "Choose sales channels and defaults for each POS module." },
    { key: "table-areas", title: "Table Areas", icon: "▦", description: "Create areas like Indoor and Outdoor, then assign tables to each area." },
    { key: "customer-details", title: "Customer Details", icon: "👤", description: "Choose which sale channels require customer name and mobile number." },
    { key: "sales-channels", title: "Sales Channels", icon: "🛍️", description: "Create and manage where menu items can be sold." },
    { key: "billing-rules", title: "Billing Rules", icon: "🧮", description: "Set payment, invoice numbering and bill rounding rules." },
    { key: "non-chargeable", title: "Non-chargeable Reasons", icon: "📝", description: "Choose the reasons staff can use for no-charge bills." },
    { key: "cancellation-reasons", title: "Cancellation Reasons", icon: "↩️", description: "Manage the reasons staff select when cancelling orders." },
    { key: "discount-reasons", title: "Discount Reasons", icon: "％", description: "Manage the reasons staff select when a bill receives a discount." },
    { key: "printer-receipt", title: "Printer & Receipt", icon: "🖨️", description: "Set receipt branding, UPI details and print behavior." },
    { key: "operations", title: "Operations", icon: "🕒", description: "Set opening hours, order type and order note behavior." },
    { key: "alerts-customer-experience", title: "Alert & Customer Experience", icon: "🔔", description: "Set customer messages, KOT alerts and QR table-service notifications and sounds." },
    { key: "kitchen-kot", title: "Kitchen / KOT", icon: "👨‍🍳", description: "Control the kitchen ticket workflow." },
    { key: "data-admin", title: "Data & Admin", icon: "🛡️", description: "Configure session timeout and audit logging." },
    { key: "appearance", title: "Appearance", icon: "🎨", description: "Adjust interface density, theme label and billing buttons." },
    { key: "discount-charges", title: "Discount & Charges", icon: "％", description: "Create item-level and order-level discounts, plus service charge rules." }
];

function initializeSettingsModuleCards(){
    const overview=document.getElementById("settingsModuleOverview");
    if(!overview||overview.dataset.ready==="true")return;
    const groups=[
        {title:"Business",keys:["restaurant-profile","general-currency","operations"]},
        {title:"Charges & Discounts",keys:["discount-charges","discount-reasons","non-chargeable"]},
        {title:"Billing & Payments",keys:["payment-modes","bill-template","gst","billing-rules"]},
        {title:"POS & Orders",keys:["pos-preferences","sales-channels","customer-details","table-areas","cancellation-reasons"]},
        {title:"Kitchen & Printing",keys:["kitchen-kot","thermal-printer","printer-receipt"]},
        {title:"Notifications & Experience",keys:["alerts-customer-experience"]},
        {title:"System",keys:["appearance","data-admin"]}
    ];
    const byKey=new Map(SETTINGS_FEATURES.map(feature=>[feature.key,feature]));
    const used=new Set();
    const row=feature=>`<button type="button" class="settings-directory-row" onclick="showSettingsFeature('${feature.key}')"><strong>${esc(feature.title)}</strong><span>${esc(feature.description)}</span></button>`;
    const sections=groups.map(group=>{
        const features=group.keys.map(key=>byKey.get(key)).filter(Boolean);
        features.forEach(feature=>used.add(feature.key));
        return features.length?`<section class="settings-directory-group"><h3>${esc(group.title)}</h3><div>${features.map(row).join("")}</div></section>`:"";
    });
    const remaining=SETTINGS_FEATURES.filter(feature=>!used.has(feature.key));
    if(remaining.length)sections.push(`<section class="settings-directory-group"><h3>Other settings</h3><div>${remaining.map(row).join("")}</div></section>`);
    overview.innerHTML=sections.join("");
    overview.dataset.ready="true";
}

function showSettingsFeature(featureKey = "") {
    initializeSettingsModuleCards();
    const overview = document.getElementById("settingsModuleOverview");
    const detailHeader = document.getElementById("settingsFeatureHeader");
    const title = document.getElementById("settingsFeatureTitle");
    const description = document.getElementById("settingsFeatureDescription");
    const feature = SETTINGS_FEATURES.find(item => item.key === featureKey);
    const cards = [...document.querySelectorAll("#settings [data-settings-feature]")];
    const activeCard = feature ? cards.find(card => card.dataset.settingsFeature === feature.key) : null;
    if (feature && !activeCard) return;
    if (overview) overview.hidden = Boolean(feature);
    if (detailHeader) detailHeader.hidden = !feature;
    if (title) title.textContent = feature?.title || "Settings";
    if (description) description.textContent = feature?.description || "Manage restaurant, billing and POS preferences.";
    cards.forEach(card => { card.hidden = card !== activeCard; card.classList.toggle("settings-feature-active", card === activeCard); });
    document.querySelectorAll("#settings .settings-grid").forEach(grid => {
        const hasActiveCard = Boolean(activeCard && grid.contains(activeCard));
        grid.style.display = hasActiveCard ? "grid" : "none";
    });
    const footerActions = document.getElementById("settingsFooterActions");
    if (footerActions) footerActions.hidden = !feature;
}

function normalizeTableAreas(value = appSettings.tableAreas) {
    const seen = new Set();
    return (Array.isArray(value) ? value : []).map(area => ({
        id: String(area?.id || "").trim().slice(0, 80),
        name: String(area?.name || "").trim().slice(0, 80)
    })).filter(area => {
        if (!area.id || !area.name || seen.has(area.id)) return false;
        seen.add(area.id);
        return true;
    }).slice(0, 50);
}

function renderTableAreas() {
    appSettings.tableAreas = normalizeTableAreas();
    const list = document.getElementById("tableAreasList");
    if (!list) return;
    if (!appSettings.tableAreas.length) {
        list.innerHTML = '<div class="table-area-empty">No areas yet. Add your first area, such as Indoor or Outdoor.</div>';
    } else {
        list.innerHTML = appSettings.tableAreas.map(area => {
            const count = (restaurantTables || []).filter(table => String(table.area_id || "") === area.id).length;
            return `<div class="table-area-setting-row"><span class="table-area-setting-icon" aria-hidden="true">▦</span><strong>${esc(area.name)}</strong><small>${count} ${count === 1 ? "table" : "tables"}</small><button type="button" class="table-action-btn table-delete-btn" onclick="deleteTableArea('${esc(area.id)}')" ${count ? "disabled title='Move its tables to another area first'" : ""}>Remove</button></div>`;
        }).join("");
    }
    renderTableAreaSelects();
    renderTableViewAreaFilters();
}

async function persistTableAreas() {
    const status = document.getElementById("tableAreasSaveStatus");
    if (status) status.textContent = "Saving areas…";
    try {
        await api("/settings", { method: "PUT", body: JSON.stringify({ tableAreas: normalizeTableAreas() }) });
        localStorage.setItem(settingsLocalStorageKey(), JSON.stringify(appSettings));
        if (status) status.textContent = "Areas saved for this business.";
        renderTableAreas();
    } catch (error) {
        if (status) status.textContent = `Could not save areas: ${error.message || "Please try again."}`;
        throw error;
    }
}

async function addTableArea() {
    const input = document.getElementById("newTableAreaName");
    const name = String(input?.value || "").trim().slice(0, 80);
    if (!name) return input?.focus();
    if (appSettings.tableAreas.length >= 50) return alert("You can create up to 50 table areas.");
    if (appSettings.tableAreas.some(area => area.name.toLocaleLowerCase() === name.toLocaleLowerCase())) return alert("An area with this name already exists.");
    const previous = appSettings.tableAreas;
    appSettings.tableAreas = [...previous, { id: `area_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, name }];
    if (input) input.value = "";
    renderTableAreas();
    try { await persistTableAreas(); }
    catch (_) { appSettings.tableAreas = previous; renderTableAreas(); }
}

async function deleteTableArea(areaId) {
    const area = appSettings.tableAreas.find(entry => entry.id === String(areaId));
    if (!area) return;
    const count = (restaurantTables || []).filter(table => String(table.area_id || "") === area.id).length;
    if (count) return alert(`Move the ${count} table${count === 1 ? "" : "s"} out of ${area.name} before removing the area.`);
    const previous = appSettings.tableAreas;
    appSettings.tableAreas = previous.filter(entry => entry.id !== area.id);
    renderTableAreas();
    try { await persistTableAreas(); }
    catch (_) { appSettings.tableAreas = previous; renderTableAreas(); }
}

function renderTableAreaSelects() {
    ["newTableArea", "editTableArea", "adhocTableArea"].forEach(id => {
        const select = document.getElementById(id);
        if (!select) return;
        const selected = select.value;
        select.innerHTML = `<option value="">No area</option>${appSettings.tableAreas.map(area => `<option value="${esc(area.id)}">${esc(area.name)}</option>`).join("")}`;
        if ([...select.options].some(option => option.value === selected)) select.value = selected;
    });
}

function renderTableViewAreaFilters() {
    const select = document.getElementById("tableViewAreaFilters");
    if (!select) return;
    const options = [{ id: "all", name: "All Tables" }, ...appSettings.tableAreas];
    if (!options.some(area => area.id === tableViewAreaFilter)) tableViewAreaFilter = "all";
    select.innerHTML = options.map(area => `<option value="${esc(area.id)}">${esc(area.name)}</option>`).join("");
    select.value = tableViewAreaFilter;
}

function showMenuModuleView(view = "overview") {
    const overview = document.getElementById("menuModuleOverview");
    const header = document.getElementById("menuDetailHeader");
    const items = document.getElementById("menuItemsPanel");
    const categories = document.getElementById("menuCategoriesPanel");
    const accounts = document.getElementById("menuAccountsPanel");
    const options = document.getElementById("menuOptionsPanel");
    const title = document.getElementById("menuDetailTitle");
    const description = document.getElementById("menuDetailDescription");
    const isOverview = view === "overview";
    if (overview) overview.hidden = !isOverview;
    if (header) header.hidden = isOverview;
    if (items) items.hidden = view !== "items";
    if (categories) categories.hidden = view !== "categories";
    if (accounts) accounts.hidden = view !== "accounts";
    if (options) options.hidden = view !== "options";
    if (title) title.textContent = view === "categories" ? "Categories" : view === "accounts" ? "Menu Accounts" : view === "options" ? "Item option" : "Menu Items";
    if (description) description.textContent = view === "categories"
        ? "Create and organize the categories used throughout your menu."
        : view === "accounts"
            ? "Group menu categories into accounts and filter them while billing."
        : view === "options"
            ? "Set up the choices customers can select for each menu item."
            : "Manage your catalog, pricing, availability, variants and KOT routing.";
    if (view === "accounts") {
        renderMenuAccountsMaster();
        loadMenuCategories().then(() => renderMenuAccountsMaster());
    }
    if (view === "options") renderMenuOptionSetsOverview();
}

function showKOTGroupsView(view = "overview") {
    const overview = document.getElementById("kotGroupsOverview");
    const detail = document.getElementById("kotGroupsDetail");
    const editor = document.getElementById("kotGroupEditorPanel");
    const printer = document.getElementById("printerDetail");
    const kotGroupsCard = document.getElementById("kotGroupsModuleCard");
    const printerCard = document.getElementById("printerModuleCard");
    const kotGroupsHidden = appSettings.kotEnabled === false && appSettings.kotDisabledBehavior === "hide";
    if (kotGroupsCard) kotGroupsCard.hidden = !hasPermission("kot_groups", "view") || kotGroupsHidden;
    if (printerCard) printerCard.hidden = !hasPermission("printer", "view");
    if ((view === "groups" || view === "editor") && (!hasPermission("kot_groups", "view") || kotGroupsHidden)) return;
    if (view === "printer" && !hasPermission("printer", "view")) return;
    if (overview) overview.hidden = view !== "overview";
    if (detail) detail.hidden = view !== "groups";
    if (editor) editor.hidden = view !== "editor";
    if (printer) printer.hidden = view !== "printer";
    if (view === "groups") loadKOTGroups();
    if (view === "printer") loadPrinters();
}

function showAdvancedReportsView(reportKey = "overview") {
    const overview = document.getElementById("advancedReportsOverview");
    const details = document.getElementById("advancedReportDetails");
    const title = document.getElementById("advancedReportDetailTitle");
    const description = document.getElementById("advancedReportDetailDescription");
    const reports = {
        "hourly-sales": { title: "Hourly Sales", description: "Compare orders and sales across each hour." },
        "weekday-sales": { title: "Sales by Weekday", description: "Find the busiest and highest earning days." },
        "daypart-sales": { title: "Sales by Daypart", description: "Compare sales across breakfast, lunch, afternoon, evening and late night." },
        "top-customers": { title: "Top Customers", description: "See your highest value customers for this period." },
        "cancelled-orders": { title: "Cancelled & Voided Orders", description: "Review cancelled and voided orders, reasons, staff names, time and order value." },
        "discount-orders": { title: "Discounted Orders", description: "Review completed orders that used a discount." },
        "non-chargeable-orders": { title: "Non-chargeable Orders", description: "Review completed orders with no payment collected." }
    };
    const selected = reports[reportKey];
    if (overview) overview.hidden = Boolean(selected);
    if (details) details.hidden = !selected;
    if (title) title.textContent = selected?.title || "Advanced Reports";
    if (description) description.textContent = selected?.description || "Choose a report to view its details.";
    document.querySelectorAll("[data-advanced-report-panel]").forEach(panel => { panel.hidden = panel.dataset.advancedReportPanel !== reportKey; });
}

function showSalesReportView(reportKey = "overview") {
    const reports = {
        "sales-summary": { title: "Sales Summary", description: "Gross sales, discounts, charges, tax and payment totals.", body: "reportSalesSummaryBody" },
        payments: { title: "Payment Breakdown", description: "Collections by payment method.", body: "reportPaymentBody" },
        "best-items": { title: "Best Selling Items", description: "Most popular menu items and revenue.", body: "reportBestItemsBody" },
        category: { title: "Sales by Category", description: "Compare item quantities and revenue by menu category.", body: "reportCategoryBody" },
        "order-type": { title: "Sales by Order Type", description: "Compare dine-in, takeaway and other order channels.", body: "reportOrderTypeBody" },
        daily: { title: "Daily Sales", description: "Track sales and order counts across the selected dates.", body: "reportDailyBody" },
        gst: { title: "GST / Tax Report", description: "Taxable sales and GST collected.", body: "reportGstBody" },
        "sale-items-transaction": { title: "Sale Items by Transaction", description: "Review every sold item under its completed transaction and export the details.", body: "saleItemsTransactionBody" },
        audit: { title: "Sale Transaction Audit", description: "Review completed and voided transactions by order with invoice, payment, tax and balance details.", body: "salesAuditBody" },
        "order-activity": { title: "Order Activity Audit", description: "Review edits, cancellations, discounts, payments and staff actions recorded against orders.", body: "orderActivityAuditBody" },
        discounts: { title: "Discounted Orders", description: "Completed orders that used a discount.", body: "reportDiscountOrdersBody" },
        "non-chargeable": { title: "Non-chargeable Orders", description: "Completed orders recorded without payment.", body: "reportNonChargeableOrdersBody" }
    };
    const selected = reports[reportKey];
    const overview = document.getElementById("salesReportsOverview");
    const header = document.getElementById("salesReportDetailsHeader");
    if (overview) overview.hidden = Boolean(selected);
    if (header) header.hidden = !selected;
    setText("salesReportDetailTitle", selected?.title || "Sales Reports");
    setText("salesReportDetailDescription", selected?.description || "Choose a report to view its details.");
    Object.entries(reports).forEach(([key, report]) => {
        const panel = document.getElementById(report.body)?.closest(".dashboard-box");
        if (!panel) return;
        panel.dataset.salesReportPanel = key;
        panel.hidden = !selected || key !== reportKey;
    });
    if (reportKey === "sale-items-transaction") loadSaleItemsByTransactionReport();
    if (reportKey === "order-activity") loadOrderActivityAuditReport();
}

let qrMenuAnalyticsDashboardPending = false;
async function loadQrMenuAnalyticsDashboard(manualRefresh = false) {
    const panel = document.getElementById("qrMenuAnalyticsDashboard");
    if (!panel) return;
    if (!currentUser || !hasPermission("reports", "view")) { panel.hidden = true; return; }
    panel.hidden = false;
    if (qrMenuAnalyticsDashboardPending) return;
    const status = document.getElementById("qrMenuAnalyticsStatus");
    const refresh = document.getElementById("qrMenuAnalyticsRefresh");
    const funnel = document.getElementById("qrMenuAnalyticsFunnel");
    const popular = document.getElementById("qrMenuAnalyticsPopular");
    qrMenuAnalyticsDashboardPending = true;
    if (refresh) refresh.disabled = true;
    if (status) status.textContent = "Loading QR activity for the last 30 days…";
    try {
        const result = await api("/reports/qr-menu-analytics");
        const summary = result.summary || {};
        const metrics = [
            ["qrMenuAnalyticsViews", summary.menuViews], ["qrMenuAnalyticsVisitors", summary.uniqueVisitors],
            ["qrMenuAnalyticsCarts", summary.cartsStarted], ["qrMenuAnalyticsCheckouts", summary.checkoutStarts],
            ["qrMenuAnalyticsOrders", summary.qrOrders], ["qrMenuAnalyticsAbandoned", summary.abandonedCarts],
        ];
        metrics.forEach(([id, value]) => setText(id, Number(value || 0).toLocaleString()));
        setText("qrMenuAnalyticsConversion", `${Number(summary.conversionRate || 0).toFixed(1)}%`);

        const steps = [
            ["Menu views", summary.menuViews], ["Unique visitors", summary.uniqueVisitors],
            ["Carts started", summary.cartsStarted], ["Checkout starts", summary.checkoutStarts],
            ["QR orders", summary.qrOrders],
        ].map(([label, value]) => [label, Math.max(0, Number(value) || 0)]);
        const maxStep = Math.max(1, ...steps.map(([, value]) => value));
        if (funnel) funnel.innerHTML = steps.map(([label, value]) => {
            const width = value ? Math.max(3, Math.round(value / maxStep * 100)) : 0;
            return `<div class="qr-analytics-funnel-row"><div><span>${esc(label)}</span><strong>${value.toLocaleString()}</strong></div><span class="qr-analytics-funnel-track"><i style="width:${width}%"></i></span></div>`;
        }).join("");

        const items = Array.isArray(result.popularItems) ? result.popularItems.slice(0, 8) : [];
        const maxQty = Math.max(1, ...items.map(item => Number(item.quantity_sold) || 0));
        if (popular) popular.innerHTML = items.length ? items.map(item => {
            const quantity = Math.max(0, Number(item.quantity_sold) || 0);
            const width = quantity ? Math.max(3, Math.round(quantity / maxQty * 100)) : 0;
            return `<div class="qr-analytics-popular-row"><div><strong>${esc(item.item_name || "Item")}</strong><small>${esc(item.category || "Menu")} · ${quantity.toLocaleString()} sold · ${money(item.sales)}</small></div><span class="qr-analytics-popular-track"><i style="width:${width}%"></i></span></div>`;
        }).join("") : '<p class="qr-analytics-empty">No QR orders found in the last 30 days.</p>';
        if (status) status.textContent = `${manualRefresh ? "Refreshed" : "Updated"} just now · Cart abandonment counts carts with items and no later order after 30 minutes.`;
    } catch (error) {
        if (status) status.textContent = error.message || "QR menu analytics could not be loaded.";
        if (funnel) funnel.innerHTML = '<p class="qr-analytics-empty">Could not load guest activity.</p>';
        if (popular) popular.innerHTML = '<p class="qr-analytics-empty">Could not load popular items.</p>';
    } finally {
        qrMenuAnalyticsDashboardPending = false;
        if (refresh) refresh.disabled = false;
    }
}

async function loadOrderActivityAuditReport() {
    const status = document.getElementById("orderActivityAuditStatus");
    const body = document.getElementById("orderActivityAuditBody");
    const exportButton = document.querySelector(".order-activity-audit-box [data-export-module='reports']");
    const range = document.getElementById("reportDateFilter")?.value || "today";
    const from = document.getElementById("reportFromDate")?.value || "";
    const to = document.getElementById("reportToDate")?.value || "";
    if (range === "custom" && (!from || !to || from > to)) {
        if (status) status.textContent = "Choose a valid From and To date before loading order activity.";
        return;
    }
    const params = new URLSearchParams({ range });
    if (range === "custom") { params.set("from", from); params.set("to", to); }
    if (status) status.textContent = "Loading order activity…";
    if (body) body.innerHTML = '<tr><td colspan="7">Loading activity…</td></tr>';
    if (exportButton) exportButton.hidden = !hasPermission("reports", "export");
    try {
        const result = await api(`/reports/order-activity?${params.toString()}`);
        const activities = Array.isArray(result.activities) ? result.activities : [];
        if (body) body.innerHTML = activities.length ? activities.map(entry => `
            <tr>
                <td>${esc(entry.created_at ? formatPOSDateTime(entry.created_at) : "—")}</td>
                <td><strong>${esc(entry.order_number || `#${entry.order_id}`)}</strong><small class="audit-order-status">${esc(entry.order_status || "")}</small></td>
                <td>${esc(entry.order_type || "—")}${entry.table_number ? ` · ${esc(entry.table_number)}` : ""}</td>
                <td>${esc(entry.event_type || "Activity")}</td>
                <td>${esc(entry.description || "—")}</td>
                <td>${esc(entry.customer_name || "—")}</td>
                <td>${esc(entry.actor || "Staff")}${entry.actor_user_id ? ` · #${esc(entry.actor_user_id)}` : ""}</td>
            </tr>`).join("") : '<tr><td colspan="7">No order activity found for this date range.</td></tr>';
        if (status) status.textContent = `${activities.length.toLocaleString()} activity entr${activities.length === 1 ? "y" : "ies"} loaded${activities.length >= 2000 ? " · showing the newest 2,000" : ""}.`;
    } catch (error) {
        if (body) body.innerHTML = `<tr><td colspan="7">Unable to load order activity: ${esc(error.message || "Please try again.")}</td></tr>`;
        if (status) status.textContent = "Order activity could not be loaded.";
    }
}


// ==========================================
// ORDER TYPE
// ==========================================

function setOrderType(type, preserveSaleChannel = false, repriceCart = true) {
    if (!preserveSaleChannel) {
        const preferences = getPOSChannelPreferences();
        const modulePrefs = preferences[currentBillingPOSModuleKey] || preferences.newOrder;
        const fallback = POS_CHANNELS.find(channel => channel.orderType === type)?.key;
        let nextChannel = modulePrefs.defaultChannel || fallback;
        if (!modulePrefs.channels.includes(nextChannel)) nextChannel = modulePrefs.channels[0] || fallback;
        const preferredChannel = getSaleChannel(nextChannel);
        if (preferredChannel) type = preferredChannel.orderType || type;
        selectedPOSChannelKey = nextChannel;
    }
    orderType = type;
    const label = document.getElementById("orderType");
    if (label) label.textContent = type;
    const paxField = document.getElementById("billingPaxField");
    if (paxField) paxField.hidden = type !== "Dine-in";
    if (type !== "Dine-in") setBillingPaxForTable(null, 1);
    if (type !== "Dine-in") {
        const tableInput = document.getElementById("tableNumber");
        if (tableInput) tableInput.value = "";
    }
    if (repriceCart) repriceCartForCurrentChannel();
    renderBillingSaleChannelOptions();
    if (type === "Dine-in") loadTables();
    updateBillingTableSelection();
    renderBillingAdjustmentSelectors();
}

function setBillingPaxForTable(tableNumber, value = null) {
    const input = document.getElementById("billingPax");
    const table = tableNumber && Array.isArray(restaurantTables)
        ? restaurantTables.find(entry => String(entry.table_number) === String(tableNumber))
        : null;
    const capacity = Number(table?.capacity) || 0;
    if (input) {
        if (capacity > 0) input.max = String(capacity);
        else input.removeAttribute("max");
    }
    const current = Number(value ?? input?.value ?? currentBillingPax) || 1;
    currentBillingPax = Math.max(1, Math.floor(Math.min(current, capacity || current)));
    if (input) input.value = String(currentBillingPax);
}

function getCurrentBillingPax() {
    const input = document.getElementById("billingPax");
    const pax = Number(input?.value ?? currentBillingPax) || 1;
    return Math.max(1, Math.floor(pax));
}

function addToCart(id,name,price,menuItem=null,variant=null,options=[],basePrice=price,quantity=1,itemDiscountRuleId=null){
    const optionKey=(options||[]).flatMap(set=>set.options||[]).map(option=>String(option.id)).sort().join(',');
    const cartKey=menuItem?.is_open_item?`open:${id}:${Date.now()}:${Math.random().toString(36).slice(2,7)}`:`${variant?`${id}:${variant.id}`:String(id)}:${optionKey}`; const existing=cart.find(x=>String(x.cartKey)===cartKey);
    if(existing){existing.quantity+=Math.max(1,Number(quantity)||1);if(itemDiscountRuleId)existing.itemDiscountRuleId=Number(itemDiscountRuleId)||null;} else cart.push({id,variantId:variant?.id||null,cartKey,name,price:Number(price),basePrice:Number(basePrice),options:options||[],quantity:Math.max(1,Number(quantity)||1),unit:variant?.unit||menuItem?.unit||'ea',taxRate:Number(menuItem?.tax_rate??5),taxMode:menuItem?.tax_mode==='inclusive'?'inclusive':'exclusive',itemDiscountRuleId:Number(itemDiscountRuleId)||null,isOpenItem:menuItem?.is_open_item===true});
    updateCart();
}

function changeQuantity(index, amount) {

    return changeCartQuantity(index, amount);

}

function makeItemCancellationReasonEntry(item, reason, orderItemId = item?.orderItemId ?? item?.id) {
    return {
        orderItemId: Number(orderItemId) || null,
        reason: String(reason || "").trim(),
        quantity: 1,
        menuId: Number(item?.menuId ?? item?.menu_id ?? item?.id) || null,
        variantId: Number(item?.variantId ?? item?.variant_id) || null,
        itemName: String(item?.itemName ?? item?.item_name ?? item?.name ?? "Item"),
        options: Array.isArray(item?.options) ? item.options : []
    };
}

async function changeCartQuantity(index, amount) {
    const item = cart[index];
    if (!item) return;

    if (amount > 0 && Number(item.orderItemId) > 0 && Number(item.quantity) < Number(item.savedQuantity || 0)) {
        const reasonIndex = cartItemCancellationReasons.map(entry => Number(entry.orderItemId)).lastIndexOf(Number(item.orderItemId));
        if (reasonIndex >= 0) cartItemCancellationReasons.splice(reasonIndex, 1);
    }

    if (amount < 0 && Number(item.orderItemId) > 0 && Number(item.quantity) <= Number(item.savedQuantity || 0)) {
        const reason = await requestItemCancellationReason(item);
        if (!reason) return;
        cartItemCancellationReasons.push(makeItemCancellationReasonEntry(item, reason));
    }

    item.quantity += amount;
    if (item.quantity <= 0) cart.splice(index, 1);
    updateCart();
}

async function ensureSavedItemCancellationReasons(orderData) {
    const savedItems = Array.isArray(orderData?.items) ? orderData.items : [];
    for (const savedItem of savedItems) {
        const orderItemId = Number(savedItem.id ?? savedItem.orderItemId ?? savedItem.order_item_id);
        const savedQuantity = Math.max(0, Number(savedItem.quantity) || 0);
        if (!Number.isSafeInteger(orderItemId) || orderItemId <= 0 || savedQuantity <= 0) continue;

        const editedItem = cart.find(item => Number(item.orderItemId) === orderItemId);
        const editedQuantity = Math.max(0, Number(editedItem?.quantity) || 0);
        const removedQuantity = Math.max(0, savedQuantity - editedQuantity);
        if (!removedQuantity) continue;

        let recordedQuantity = cartItemCancellationReasons
            .filter(entry => Number(entry.orderItemId ?? entry.order_item_id) === orderItemId)
            .reduce((sum, entry) => sum + Math.max(0, Number(entry.quantity) || 1), 0);
        while (recordedQuantity < removedQuantity) {
            const reason = await requestItemCancellationReason({
                name: savedItem.item_name || savedItem.itemName || editedItem?.name || "Item"
            });
            if (!reason) return false;
            cartItemCancellationReasons.push(makeItemCancellationReasonEntry({
                ...editedItem,
                ...savedItem,
                orderItemId,
                menuId: savedItem.menu_id ?? savedItem.menuId ?? editedItem?.id,
                variantId: savedItem.variant_id ?? savedItem.variantId ?? editedItem?.variantId,
                itemName: savedItem.item_name || savedItem.itemName || editedItem?.name || "Item"
            }, reason, orderItemId));
            recordedQuantity += 1;
        }
    }
    return true;
}


function calculateSubtotal() {
    return cart.reduce((sum, item) => sum + Number(item.price) * Number(item.quantity), 0);
}


function getSelectedBillingAdjustment(id) {
    if (!id) return null;
    const selectedId = String(id);
    if (selectedId.startsWith("marketing:")) {
        const deal = marketingDeals.find(x => String(x.id) === selectedId.slice("marketing:".length));
        if (!isMarketingDealAvailableForCheckout(deal)) return null;
        return {
            ...deal,
            source: "marketing",
            calculation: ["percentage", "percent"].includes(String(deal.valueType || "").toLowerCase()) ? "percent" : "fixed"
        };
    }
    const rule = billingAdjustments.find(x => Number(x.id) === Number(id) && x.active !== false);
    if (!rule) return null;
    const applies = String(rule.applies_to || "all").toLowerCase();
    const channel = currentSaleChannelKey();
    if (applies !== "all" && applies !== channel) return null;
    return rule;
}

function isMarketingDealAvailableForCheckout(deal) {
    return !marketingDealUnavailableReason(deal);
}

function marketingDealLocalParts(now = new Date()) {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
        weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(now);
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const dayKey = ({ Mon: "mon", Tue: "tue", Wed: "wed", Thu: "thu", Fri: "fri", Sat: "sat", Sun: "sun" })[values.weekday];
    const dayIndex = MARKETING_WEEKDAYS.findIndex(day => day.key === dayKey);
    return {
        date: values.year + "-" + values.month + "-" + values.day,
        dayKey,
        previousDayKey: MARKETING_WEEKDAYS[(dayIndex + 6) % 7]?.key,
        minute: Number(values.hour) * 60 + Number(values.minute)
    };
}

function marketingDealScheduleUnavailableReason(deal, now = new Date()) {
    const local = marketingDealLocalParts(now);
    if (deal?.startDate && String(deal.startDate) > local.date) return "Starts " + deal.startDate;
    if (deal?.endDate && String(deal.endDate) < local.date) return "Ended " + deal.endDate;

    const allDays = MARKETING_WEEKDAYS.map(day => day.key);
    const days = Array.isArray(deal?.days) && deal.days.length
        ? deal.days.map(day => String(day).toLowerCase()).filter(day => allDays.includes(day))
        : allDays;
    const dayIsSelected = days.includes(local.dayKey);
    const startTime = String(deal?.startTime || "").trim();
    const endTime = String(deal?.endTime || "").trim();
    if (Boolean(startTime) !== Boolean(endTime)) return "Set both deal hours to use this schedule";
    if (!startTime) return dayIsSelected ? "" : "Not available today";

    const parseTime = value => {
        const match = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.exec(value);
        return match ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5)) : null;
    };
    const start = parseTime(startTime);
    const end = parseTime(endTime);
    if (start === null || end === null || start === end) return "Deal hours are invalid";
    const inWindow = start < end
        ? dayIsSelected && local.minute >= start && local.minute < end
        : (dayIsSelected && local.minute >= start) ||
          (days.includes(local.previousDayKey) && local.minute < end);
    return inWindow ? "" : "Outside deal days or hours";
}

function marketingDealUnavailableReason(deal) {
    if (!deal || deal.active === false) return "Inactive";
    const type = String(deal.type || "").trim().toLowerCase();
    if (["voucher", "payment deals"].includes(type)) return `${deal.type} needs a voucher or payment rule before it can be used at checkout`;
    if (type === "slab-based discount") return "Add slab thresholds before using this deal at checkout";
    if (!["discount", "buy x", "buy x get x", "buy x get y", "meal deals"].includes(type)) return `${deal.type || "Deal"} is not supported at checkout`;
    if (deal.forNewCustomers) return "Select and verify an eligible new customer first";
    if (deal.useMembership) return "Membership eligibility is not linked to this POS customer yet";
    if (deal.requireAuthentication) return "Customer verification is not configured for this checkout";
    if (Number(deal.maxOccurrences) > 0) return "Usage limits are not tracked for checkout yet";
    const scheduleUnavailable = marketingDealScheduleUnavailableReason(deal);
    if (scheduleUnavailable) return scheduleUnavailable;
    const channels = Array.isArray(deal.channels) ? deal.channels : [];
    const normalizeChannel = value => String(value || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (channels.length && !channels.map(normalizeChannel).includes(normalizeChannel(currentSaleChannelKey()))) return "Unavailable on this channel";
    return "";
}

function marketingDealAppliesToLine(deal, line) {
    const menuItem = currentMenu.find(item => String(item.id) === String(line.item.id));
    const selectedIds=Array.isArray(deal.itemIds)?deal.itemIds.map(String):[];
    if(selectedIds.length)return selectedIds.includes(String(line.item.id));
    if (deal.itemId && String(deal.itemId) !== String(line.item.id)) return false;
    const selectedCategories = Array.isArray(deal.categories) ? deal.categories.map(value => String(value || "").trim().toLowerCase()).filter(Boolean) : [];
    if (selectedCategories.length) {
        const category = String(menuItem?.category || line.item.category || "").trim().toLowerCase();
        if (!selectedCategories.includes(category)) return false;
    } else if (deal.category) {
        const category = menuItem?.category || line.item.category || "";
        if (String(category).trim().toLowerCase() !== String(deal.category).trim().toLowerCase()) return false;
    }
    return true;
}

function marketingDealRewardIds(deal) {
    const ids = Array.isArray(deal?.rewardItemIds) ? [...deal.rewardItemIds] : [];
    if (!ids.length && deal?.rewardItemId) ids.push(deal.rewardItemId);
    return [...new Set(ids.map(value => String(value || "").trim()).filter(Boolean))];
}

function marketingDealCartEligibility(deal, lines = cart.map(item => ({ item }))) {
    if (!deal) return { eligible: false, messages: ["Select a marketing deal."] };
    const type = String(deal.type || "").trim().toLowerCase();
    const eligibleIndexes = lines.map((line, index) => marketingDealAppliesToLine(deal, line) ? index : -1).filter(index => index >= 0);
    const eligibleQuantity = eligibleIndexes.reduce((sum, index) => sum + Math.max(0, Number(lines[index].item.quantity || 0)), 0);
    const buyQuantity = Math.max(1, Math.floor(Number(deal.buyQuantity || 1)));
    const getQuantity = Math.max(1, Math.floor(Number(deal.getQuantity || 1)));
    const minimumQuantity = Math.max(buyQuantity, Number(deal.minGroupSize || 0));
    const selectedIds = Array.isArray(deal.itemIds) ? deal.itemIds.map(String) : [];
    const names = selectedIds.length
        ? (Array.isArray(deal.itemNames) && deal.itemNames.length ? deal.itemNames : currentMenu.filter(item => selectedIds.includes(String(item.id))).map(item => item.name))
        : [];
    const selectedCategories = Array.isArray(deal.categories) && deal.categories.length ? deal.categories : (deal.category ? [deal.category] : []);
    const scope = names.length ? ` for ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more items` : ""}`
        : selectedCategories.length ? ` in ${selectedCategories.slice(0, 3).join(", ")}${selectedCategories.length > 3 ? ` and ${selectedCategories.length - 3} more categories` : ""}` : " from any category";
    const messages = [];
    const isBundle = ["buy x get x", "buy x get y", "meal deals"].includes(type);

    if (isBundle) {
        const rewardIds = type === "buy x get x"
            ? (selectedIds.length ? [] : deal.itemId ? [String(deal.itemId)] : [])
            : marketingDealRewardIds(deal);
        if (!rewardIds.length && type === "meal deals" && deal.itemId) rewardIds.push(String(deal.itemId));
        const rewardIndexes = lines.map((line, index) => {
            const itemId = line.item?.id ?? line.item?.menuId ?? line.item?.menu_id;
            return rewardIds.length ? (rewardIds.includes(String(itemId)) ? index : -1) : (marketingDealAppliesToLine(deal, line) ? index : -1);
        }).filter(index => index >= 0);
        const rewardQuantity = rewardIndexes.reduce((sum, index) => sum + Math.max(0, Number(lines[index].item.quantity || 0)), 0);
        const rewardIsAlsoEligible = !rewardIds.length || rewardIndexes.some(index => eligibleIndexes.includes(index));

        if (rewardIsAlsoEligible) {
            const neededForFirstReward = Math.max(minimumQuantity, buyQuantity + getQuantity);
            if (eligibleQuantity < neededForFirstReward) {
                messages.push(`Add ${neededForFirstReward - eligibleQuantity} more eligible item(s)${scope} to reach ${neededForFirstReward} total for Buy ${buyQuantity}, Get ${getQuantity}. Current order: ${eligibleQuantity}/${neededForFirstReward}.`);
            } else {
                const possibleFreeQuantity = Math.floor(eligibleQuantity / (buyQuantity + getQuantity)) * getQuantity;
                if (rewardQuantity < possibleFreeQuantity) {
                    const rewardLabel = rewardIds.length > 1 ? "selected" : rewardIndexes.length ? lines[rewardIndexes[0]].item.name : "reward";
                    messages.push(`Add ${possibleFreeQuantity - rewardQuantity} more ${rewardLabel} reward item(s) to receive the full deal.`);
                }
            }
        } else {
            if (eligibleQuantity < minimumQuantity) {
                messages.push(`Add ${minimumQuantity - eligibleQuantity} more qualifying item(s)${scope} (current order: ${eligibleQuantity}/${minimumQuantity} for Buy ${buyQuantity}).`);
            }
            const possibleFreeQuantity = Math.floor(eligibleQuantity / buyQuantity) * getQuantity;
            const requiredRewardQuantity = Math.max(getQuantity, possibleFreeQuantity);
            if (rewardQuantity < requiredRewardQuantity) {
                const rewardName = rewardIds.length
                    ? (rewardIds.length > 1 ? "selected" : currentMenu.find(item => String(item.id) === String(rewardIds[0]))?.name || "selected")
                    : "eligible";
                messages.push(`Add ${requiredRewardQuantity - rewardQuantity} more ${rewardName} reward item(s) (current order: ${rewardQuantity}/${requiredRewardQuantity}).`);
            }
        }
    } else if (eligibleQuantity < minimumQuantity) {
        messages.push(`Add ${minimumQuantity - eligibleQuantity} more eligible item(s)${scope} (current order: ${eligibleQuantity}/${minimumQuantity} required).`);
    }

    return { eligible: messages.length === 0, eligibleQuantity, minimumQuantity, messages };
}

function marketingDiscountPlan(rule, lines) {
    const discounts = lines.map(() => 0);
    const isMarketingDeal = rule?.source === "marketing";
    const eligibleIndexes = lines.map((line, index) => (!isMarketingDeal || marketingDealAppliesToLine(rule, line)) ? index : -1).filter(index => index >= 0);
    const eligibleLines = eligibleIndexes.map(index => lines[index]);
    const discountBase = eligibleLines.reduce((sum, line) => sum + line.net, 0);
    if (!rule || !discountBase) return { discount: 0, discountBase, discounts };

    const type = String(rule.type || "").trim().toLowerCase();
    const buyQuantity = Math.max(1, Math.floor(Number(rule.buyQuantity || 1)));
    const eligibleQuantity = eligibleLines.reduce((sum, line) => sum + Math.max(0, Number(line.item.quantity || 0)), 0);
    const hasBundlePrice = isMarketingDeal && ["buy x", "buy x get x", "buy x get y", "meal deals"].includes(type) && Number(rule.bundlePrice) > 0;
    const hasReward = isMarketingDeal && ["buy x get x", "buy x get y", "meal deals"].includes(type);
    if (isMarketingDeal && !marketingDealCartEligibility(rule, lines).eligible) return { discount: 0, discountBase, discounts };

    if (hasBundlePrice) {
        const units = [];
        for (const index of eligibleIndexes) {
            const line = lines[index];
            const quantity = Math.max(0, Number(line.item.quantity || 0));
            const wholeQuantity = Math.floor(quantity);
            const unitNet = quantity ? Math.max(0, line.net) / quantity : 0;
            const unitGross = unitNet * (1 + Math.max(0, Number(line.rate || 0)) / 100);
            for (let unit = 0; unit < wholeQuantity; unit++) units.push({ index, unitNet, unitGross });
        }
        units.sort((a, b) => b.unitGross - a.unitGross || a.index - b.index);
        const completeUnitCount = Math.min(units.length, Math.floor(eligibleQuantity / buyQuantity) * buyQuantity);
        const bundlePrice = Math.max(0, Number(rule.bundlePrice));
        for (let offset = 0; offset + buyQuantity <= completeUnitCount; offset += buyQuantity) {
            const group = units.slice(offset, offset + buyQuantity);
            const groupNet = group.reduce((sum, unit) => sum + unit.unitNet, 0);
            const groupGross = group.reduce((sum, unit) => sum + unit.unitGross, 0);
            if (groupGross <= bundlePrice || groupGross <= 0 || groupNet <= 0) continue;
            const netDiscount = groupNet * ((groupGross - bundlePrice) / groupGross);
            for (const unit of group) {
                const share = groupNet ? netDiscount * (unit.unitNet / groupNet) : 0;
                discounts[unit.index] = Math.min(lines[unit.index].net, discounts[unit.index] + share);
            }
        }
    }

    if (hasReward) {
        const rewardIds = type === "buy x get x"
            ? (Array.isArray(rule.itemIds) && rule.itemIds.length ? [] : rule.itemId ? [String(rule.itemId)] : [])
            : marketingDealRewardIds(rule);
        if (!rewardIds.length && type === "meal deals" && rule.itemId) rewardIds.push(String(rule.itemId));
        const rewardIndexes = lines.map((line, index) => {
            const itemId = line.item?.id ?? line.item?.menuId ?? line.item?.menu_id;
            return rewardIds.length ? (rewardIds.includes(String(itemId)) ? index : -1) : (marketingDealAppliesToLine(rule, line) ? index : -1);
        }).filter(index => index >= 0);
        const getQuantity = Math.max(1, Math.floor(Number(rule.getQuantity || 1)));
        const rewardQuantity = rewardIndexes.reduce((sum, index) => sum + Math.max(0, Number(lines[index].item.quantity || 0)), 0);
        const rewardIsAlsoEligible = rewardIndexes.some(index => eligibleIndexes.includes(index));
        let freeUnits = rewardIsAlsoEligible
            ? Math.floor(eligibleQuantity / (buyQuantity + getQuantity)) * getQuantity
            : Math.floor(eligibleQuantity / buyQuantity) * getQuantity;
        freeUnits = Math.min(freeUnits, rewardQuantity);
        const cheapestFirst = rewardIndexes.sort((a, b) => (lines[a].net / Math.max(Number(lines[a].item.quantity || 1), 1)) - (lines[b].net / Math.max(Number(lines[b].item.quantity || 1), 1)));
        for (const index of cheapestFirst) {
            if (freeUnits <= 0) break;
            const line = lines[index];
            const quantity = Math.max(0, Number(line.item.quantity || 0));
            const unitNet = quantity ? Math.max(0, line.net) / quantity : 0;
            const freeOnLine = Math.min(Math.floor(quantity), freeUnits);
            discounts[index] = Math.min(line.net, discounts[index] + unitNet * freeOnLine);
            freeUnits -= freeOnLine;
        }
        return { discount: discounts.reduce((sum, amount) => sum + amount, 0), discountBase: rewardIndexes.reduce((sum, index) => sum + lines[index].net, 0) + (hasBundlePrice ? discountBase : 0), discounts };
    }

    if (hasBundlePrice) return { discount: discounts.reduce((sum, amount) => sum + amount, 0), discountBase, discounts };

    let discount = 0;
    if (isMarketingDeal && String(rule.valueType || "").toLowerCase() === "price") {
        discount = eligibleLines.reduce((sum, line) => sum + Math.max(0, line.net - Math.min(line.net, Number(rule.value || 0) * Number(line.item.quantity || 0))), 0);
    } else {
        discount = rule.calculation === "percent"
            ? discountBase * Math.max(0, Number(rule.value || 0)) / 100
            : Math.max(0, Number(rule.value || 0));
    }
    discount = Math.min(discountBase, Math.max(0, discount));
    let left = discount;
    eligibleIndexes.forEach((index, position) => {
        const line = lines[index];
        const amount = position === eligibleIndexes.length - 1 ? left : discount * (line.net / discountBase);
        discounts[index] = Math.min(line.net, amount);
        left = Math.max(0, left - discounts[index]);
    });
    return { discount: discounts.reduce((sum, amount) => sum + amount, 0), discountBase, discounts };
}

function billingOverrideInputValue(kind){
    return String(document.getElementById(kind === "discount" ? "billingDiscountOverride" : "billingChargeOverride")?.value || "").trim();
}

function billingOverrideChanged(kind){
    const raw = billingOverrideInputValue(kind);
    const selectedRule = document.getElementById(kind === "discount" ? "billingDiscountSelect" : "billingChargeSelect")?.value || "";
    const current = raw === "" ? null : Number(raw);
    const baseline = billingOverrideBaseline[kind];
    // A typed amount takes precedence over the selected reusable rule, so it
    // must still be permission-checked even while that rule's select has a value.
    if (current === null && selectedRule) return false;
    if (baseline === null || baseline === undefined) return current !== null;
    if (current === null) return true;
    return !Number.isFinite(current) || Math.abs(current - Number(baseline)) > 0.009;
}

function configureBillingOverrideInputs(){
    const discountAllowed = hasFeaturePermission("override_discount");
    const chargeAllowed = hasFeaturePermission("override_charge");
    const discountWrap = document.getElementById("billingDiscountOverrideWrap");
    const chargeWrap = document.getElementById("billingChargeOverrideWrap");
    if (discountWrap) discountWrap.hidden = !discountAllowed;
    if (chargeWrap) chargeWrap.hidden = !chargeAllowed;
    const discountInput = document.getElementById("billingDiscountOverride");
    const chargeInput = document.getElementById("billingChargeOverride");
    if (discountInput) discountInput.readOnly = !discountAllowed;
    if (chargeInput) chargeInput.readOnly = !chargeAllowed;
}

function onBillingChargeRuleChanged(){
    const input = document.getElementById("billingChargeOverride");
    if (input) input.value = "";
    updateCart();
    updateBillingAdjustmentSummary();
}

function getBillingBreakdown() {
    const discountId = document.getElementById("billingDiscountSelect")?.value || "";
    const chargeId = document.getElementById("billingChargeSelect")?.value || "";
    const discountRule = getSelectedBillingAdjustment(discountId);
    const chargeRule = getSelectedBillingAdjustment(chargeId);

    const gstCalculationEnabled = appSettings.gstCalculationEnabled !== false;
    const lines = cart.map(item => {
        const gross = Number(item.price || 0) * Number(item.quantity || 0);
        const rate = gstCalculationEnabled ? Math.max(0, Number(item.taxRate ?? appSettings.gstRate ?? 0)) : 0;
        const inclusive = gstCalculationEnabled && item.taxMode === "inclusive";
        const net = inclusive && rate ? gross / (1 + rate / 100) : gross;
        return { item, gross, rate, inclusive, net };
    });

    const subtotal = lines.reduce((sum, x) => sum + x.net, 0);

    const itemDiscounts = lines.map(line => getCartItemDiscountAmount(line.item));
    const itemDiscount = itemDiscounts.reduce((sum, amount) => sum + amount, 0);
    const remainingLines = lines.map((line, index) => ({ ...line, net: Math.max(0, line.net - itemDiscounts[index]) }));
    if(billingDiscountOverridePercent && billingDiscountOverridePercent.ruleId===String(discountId)){
        const overrideInput=document.getElementById("billingDiscountOverride");
        const base=remainingLines.reduce((sum,line)=>sum+line.net,0);
        if(overrideInput)overrideInput.value=(base*billingDiscountOverridePercent.percent/100).toFixed(2);
    }
    const discountOverrideRaw = billingOverrideInputValue("discount");
    const hasManualDiscount = discountOverrideRaw !== "";
    const manualDiscountValue = hasManualDiscount && Number.isFinite(Number(discountOverrideRaw)) ? Math.max(0, Number(discountOverrideRaw)) : 0;
    const effectiveDiscountRule = hasManualDiscount
        ? { kind: "discount", calculation: "fixed", value: manualDiscountValue, name: "Manual discount" }
        : discountRule;
    const discountPlan = marketingDiscountPlan(effectiveDiscountRule, remainingLines);
    const orderDiscount = discountPlan.discount;
    const discount = itemDiscount + orderDiscount;
    const itemDiscountRequiresReason = cart.some(item => {
        const ruleId=Number(item.itemDiscountRuleId)||0;
        const rule=ruleId?getSelectedBillingAdjustment(ruleId):null;
        return ruleId>0&&rule?.reason_required===true;
    });
    const orderDiscountRequiresReason = orderDiscount>0 && discountRule?.source!=="marketing" && discountRule?.reason_required===true;
    const discountReasonRequired = Boolean((itemDiscount>0&&itemDiscountRequiresReason)||(orderDiscount>0&&orderDiscountRequiresReason));
    const marketingEligibility = !hasManualDiscount && discountRule?.source === "marketing"
        ? marketingDealCartEligibility(discountRule, remainingLines)
        : null;
    const marketingDealApplied = Boolean(marketingEligibility?.eligible && orderDiscount > 0);
    let gst = 0;
    let inclusiveTax = 0;
    let exclusiveTax = 0;
    let totalBeforeCharge = 0;
    const taxesByRate = {};
    const taxableBasesByRate = {};

    for (const [index, line] of lines.entries()) {
        const adjustedNet = Math.max(0, line.net - itemDiscounts[index] - Number(discountPlan.discounts[index] || 0));
        const lineTax = adjustedNet * line.rate / 100;
        gst += lineTax;
        if (line.inclusive) inclusiveTax += lineTax;
        else exclusiveTax += lineTax;
        taxesByRate[String(line.rate)] = (taxesByRate[String(line.rate)] || 0) + lineTax;
        if (line.rate > 0) taxableBasesByRate[String(line.rate)] = (taxableBasesByRate[String(line.rate)] || 0) + adjustedNet;
        totalBeforeCharge += adjustedNet + lineTax;
    }
    const taxBreakdown = buildTaxComponentsFromGroups(
        Object.entries(taxableBasesByRate).map(([rate, base]) => ({ rate: Number(rate), base })),
        gst
    );

    const taxable = Math.max(0, subtotal - discount);
    let serviceCharge = 0;
    const chargeOverrideRaw = billingOverrideInputValue("charge");
    const hasManualCharge = chargeOverrideRaw !== "";
    const manualChargeValue = hasManualCharge && Number.isFinite(Number(chargeOverrideRaw)) ? Math.max(0, Number(chargeOverrideRaw)) : 0;
    if (hasManualCharge) {
        serviceCharge = manualChargeValue;
    } else if (chargeRule) {
        serviceCharge = chargeRule.calculation === "percent"
            ? taxable * Math.max(0, Number(chargeRule.value || 0)) / 100
            : Math.max(0, Number(chargeRule.value || 0));
    }

    const unroundedTotal = Math.max(0, totalBeforeCharge + serviceCharge);
    const roundingMode = ["none", "nearest", "up", "down"].includes(appSettings.totalRoundingMode)
        ? appSettings.totalRoundingMode
        : appSettings.roundTotals ? "nearest" : "none";
    let total = unroundedTotal;
    if (roundingMode === "nearest") total = Math.round(unroundedTotal);
    else if (roundingMode === "up") total = Math.ceil(unroundedTotal);
    else if (roundingMode === "down") total = Math.floor(unroundedTotal);
    total = Math.max(0, total);

    return {
        subtotal, discount, orderDiscount, itemDiscount, itemDiscounts, serviceCharge, gst, inclusiveTax, exclusiveTax,
        total, unroundedTotal, roundingAdjustment: total - unroundedTotal, roundingMode, taxable, gstRate: null, taxesByRate, taxBreakdown,
        discountReason: discountReasonRequired ? String(document.getElementById("billingDiscountReason") ? document.getElementById("billingDiscountReason").value : currentOpenOrderData?.order?.discount_adjustment_name || "").trim() : "",
        discountReasonRequired,
        discountId: hasManualDiscount || discountRule?.source === "marketing" ? null : discountRule?.id || null,
        chargeId: hasManualCharge ? null : chargeRule?.id || null,
        discountName: hasManualDiscount ? "Manual discount" : discountRule?.source === "marketing" ? (marketingDealApplied ? String(discountRule.name || "") : "") : (discountRule?.name || (itemDiscount>0?"Item discounts":"")),
        chargeName: hasManualCharge ? "Manual charge" : chargeRule?.name || "",
        marketingDealId: !hasManualDiscount && marketingDealApplied ? String(discountRule.id) : null,
        marketingDealName: !hasManualDiscount && marketingDealApplied ? String(discountRule.name || "") : "",
        discountOverride: billingOverrideChanged("discount"),
        chargeOverride: billingOverrideChanged("charge")
    };
}

function updateBill() {
    const b = getBillingBreakdown();
    const subtotal = b.subtotal, gst = b.gst, total = b.total;


    const subtotalElement =
        document.getElementById("subtotal");

    if (subtotalElement) {

        subtotalElement.textContent =
            money(subtotal);

    }


    const gstElement =
        document.getElementById("gst");

    if (gstElement) {

        gstElement.textContent =
            money(gst);

    }
    renderLiveTaxBreakdown("billingTaxBreakdown", b.taxBreakdown);


    setText("discountAmount", money(b.discount));
    setText("serviceChargeAmount", money(b.serviceCharge));
    const roundingRow = document.getElementById("billingRoundingRow");
    if (roundingRow) roundingRow.style.display = Math.abs(Number(b.roundingAdjustment || 0)) < 0.005 ? "none" : "flex";
    setText("billingRoundingAmount", money(b.roundingAdjustment || 0));
    const discountLabel = document.getElementById("billingDiscountLabel");
    if (discountLabel) discountLabel.textContent = b.discountName ? `Discount · ${b.discountName}` : "Discount";
    const chargeLabel = document.getElementById("billingChargeLabel");
    if (chargeLabel) chargeLabel.textContent = b.chargeName ? `Charge · ${b.chargeName}` : "Service Charge";
    const totalElement =
        document.getElementById("total");

    if (totalElement) {

        totalElement.textContent =
            money(total);

    }

    setText("billingSummaryCount", String(cart.reduce((sum, item) => sum + Number(item.quantity || 0), 0)).padStart(2, "0"));
    setText("billingSummaryTotal", money(total));
    updateBillingAdjustmentSummary();

}


function previewCurrentBill() {
    const breakdown = getBillingBreakdown();
    const order = currentOpenOrderData?.order || {};
    openBillPreview({
        viewMode: "clean",
        orderNumber: order.order_number || "New Order",
        invoiceNumber: currentOpenOrderData?.invoice?.invoice_number || null,
        orderType,
        billingSettingsSnapshot: currentOpenOrderData?.order?.billing_settings_snapshot || billingSettingsSnapshotForChannel(),
        tableNumber: document.getElementById("tableNumber")?.value || null,
        pax: orderType === "Dine-in" ? getCurrentBillingPax() : null,
        subtotal: breakdown.subtotal,
        discount: breakdown.discount,
        discountName: breakdown.discountName,
        serviceCharge: breakdown.serviceCharge,
        chargeName: breakdown.chargeName,
        gst: breakdown.gst,
        taxBreakdown: breakdown.taxBreakdown,
        total: breakdown.total,
        roundingAdjustment: breakdown.roundingAdjustment,
        paymentMethod: order.payment_method || "Pending",
        paymentAllocations: currentOpenOrderData?.paymentSummary?.allocations || [],
        amountCollected: Number(currentOpenOrderData?.paymentSummary?.amountCollected || 0),
        amountDue: Math.max(0, breakdown.total - Number(currentOpenOrderData?.paymentSummary?.amountCollected || 0)),
        customerName: document.getElementById("billingCustomerNameQuick")?.value.trim() || "",
        customerPhone: document.getElementById("billingCustomerPhoneQuick")?.value.trim() || "",
        customerEmail: document.getElementById("billingCustomerEmailQuick")?.value.trim() || "",
        customerGstin: document.getElementById("billingCustomerGstinQuick")?.value.trim() || "",
        customerBirthDate: document.getElementById("billingCustomerBirthDateQuick")?.value || "",
        customerAddress: document.getElementById("billingCustomerAddressQuick")?.value.trim() || "",
        customerCity: document.getElementById("billingCustomerCityQuick")?.value.trim() || "",
        customerState: document.getElementById("billingCustomerStateQuick")?.value.trim() || "",
        items: cart.map(item => ({
            name: item.name,
            price: Number(item.price),
            quantity: Number(item.quantity),
            options: item.options || [],
            itemDiscountAmount: getCartItemDiscountAmount(item),
            itemDiscountName: getSelectedBillingAdjustment(item.itemDiscountRuleId)?.name || "",
            taxRate: Number(item.taxRate ?? appSettings.gstRate ?? 0),
            taxMode: item.taxMode || "exclusive"
        }))
    });
}
function updateCart() {
    renderTableViewItemEditorCart();

    const box =
        document.getElementById("cartItems");


    if (!box) {

        return;

    }


    box.innerHTML = "";


    if (!cart.length) {

        box.innerHTML =
            '<p class="empty">No items added.</p>';

        updateBill();
        refreshSideBillPreview();

        return;

    }


    cart.forEach(function(item, index) {

        const row =
            document.createElement("div");

        row.className =
            "cart-item";

        const lineDiscount = getCartItemDiscountAmount(item);

        row.innerHTML = `

            <div>

                <div class="cart-item-name">${esc(item.name)}</div>
                ${item.options?.length?`<small class="cart-item-options">${esc(formatItemOptionNames(item.options))}</small>`:''}

                <small>
                    ${money(item.price)} each
                </small>
            </div>


            <div class="quantity">

                <button
                    onclick="changeQuantity(${index}, -1)"
                >
                    −
                </button>

                <span>
                    ${item.quantity}
                </span>

                <button
                    onclick="changeQuantity(${index}, 1)"
                >
                    +
                </button>

            </div>


            <strong class="cart-item-total">
                ${money(Math.max(0,item.price*item.quantity-lineDiscount))}
            </strong>

        `;


        box.appendChild(row);

    });


    updateBill();
    refreshSideBillPreview();

}

function refreshSideBillPreview() {
    const modal = document.getElementById("billModal");
    if ((modal?.classList.contains("bill-preview-sidecar") || modal?.classList.contains("bill-preview-clean")) && modal.style.display !== "none") previewCurrentBill();
}


// ==========================================
// MENU
// ==========================================

const DEFAULT_POS_CHANNELS = [
    { key: "dine_in", label: "Dine in", orderType: "Dine-in" },
    { key: "takeaway", label: "Takeaway", orderType: "Takeaway" },
    { key: "delivery", label: "Delivery", orderType: "Takeaway" },
    { key: "online", label: "Slash", orderType: "Takeaway", qrMenu: true }
];
const BUILT_IN_POS_CHANNEL_KEYS = new Set(DEFAULT_POS_CHANNELS.map(channel => channel.key));
let POS_CHANNELS = DEFAULT_POS_CHANNELS.map(channel => ({ ...channel }));
function normalizePOSChannels(value) {
    const source = Array.isArray(value) ? value : [];
    const fallbackCopies = typeof appSettings !== "undefined" && appSettings?.autoPrint === true ? appSettings.billCopies : 0;
    const defaultsByKey = new Map(DEFAULT_POS_CHANNELS.map(channel => [channel.key, channel]));
    const sourceByKey = new Map(source.map(channel => [String(channel?.key || "").trim().toLowerCase(), channel]));
    const entries = [...DEFAULT_POS_CHANNELS.map(channel => ({ ...channel, ...(sourceByKey.get(channel.key) || {}) })), ...source.filter(channel => !defaultsByKey.has(String(channel?.key || "").trim().toLowerCase()))].slice(0, 44);
    const seen = new Set();
    const channels = entries.map(channel => {
        const key = String(channel?.key || "").trim().toLowerCase();
        const fixed = defaultsByKey.get(key);
        const qrMenu = fixed ? fixed.qrMenu === true : channel?.qrMenu === true;
        const allowedKotModes = qrMenu ? ["accepted", "never"] : ["never", "save", "checkout"];
        const fallbackKotMode = qrMenu ? "accepted" : (["never", "save", "checkout"].includes(appSettings?.kotPrintMode) ? appSettings.kotPrintMode : "never");
        const requestedKotMode = String(channel?.kotPrintMode || "");
        return {
            key,
            label: String(fixed?.label || channel?.label || "").trim().slice(0, 60),
            orderType: fixed?.orderType || (channel?.orderType === "Dine-in" ? "Dine-in" : channel?.orderType === "Takeaway" ? "Takeaway" : ""),
            qrMenu,
            billCopies: Math.min(20, Math.max(0, Math.floor(Number(channel?.billCopies ?? fallbackCopies) || 0))),
            kotPrintMode: allowedKotModes.includes(requestedKotMode) ? requestedKotMode : fallbackKotMode
        };
    }).filter(channel => {
        if (!/^[a-z][a-z0-9_]{1,19}$/.test(channel.key) || !channel.label || !channel.orderType || seen.has(channel.key)) return false;
        seen.add(channel.key);
        return true;
    });
    if (!channels.some(channel => channel.orderType === "Dine-in") || !channels.some(channel => channel.orderType === "Takeaway") || !channels.some(channel => channel.qrMenu)) return DEFAULT_POS_CHANNELS.map(channel => ({ ...channel }));
    return channels;
}
function syncPOSChannelsFromSettings() {
    POS_CHANNELS = normalizePOSChannels(appSettings.posSalesChannels);
    appSettings.posSalesChannels = POS_CHANNELS.map(channel => ({ ...channel }));
}
function getSaleChannel(key) { return POS_CHANNELS.find(channel => channel.key === String(key || "")) || null; }
function getKOTPrintModeForChannel(key = currentSaleChannelKey()) {
    const channel = getSaleChannel(key);
    if (channel?.qrMenu) return ["accepted", "never"].includes(channel.kotPrintMode) ? channel.kotPrintMode : "accepted";
    return ["never", "save", "checkout"].includes(channel?.kotPrintMode)
        ? channel.kotPrintMode
        : (["never", "save", "checkout"].includes(appSettings?.kotPrintMode) ? appSettings.kotPrintMode : "never");
}
function defaultPOSChannelPreferences() {
    const dineIn = POS_CHANNELS.filter(channel => channel.orderType === "Dine-in").map(channel => channel.key);
    const takeaway = POS_CHANNELS.filter(channel => channel.orderType === "Takeaway").map(channel => channel.key);
    return {
        newOrder: { channels: takeaway, defaultChannel: takeaway[0] || "takeaway" },
        tableView: { channels: dineIn, defaultChannel: dineIn[0] || "dine_in" }
    };
}
function normalizePOSChannelPreferences(value) {
    const defaults = defaultPOSChannelPreferences();
    const normalizeModule = function(moduleValue, fallback, moduleKey) {
        const valid = Array.isArray(moduleValue?.channels) ? moduleValue.channels.filter(key => POS_CHANNELS.some(channel => channel.key === key && (moduleKey === "newOrder" || channel.orderType === "Dine-in"))) : [];
        const channels = valid.length ? [...new Set(valid)] : fallback.channels.slice();
        const defaultChannel = channels.includes(moduleValue?.defaultChannel) ? moduleValue.defaultChannel : channels[0];
        return { channels, defaultChannel };
    };
    const newOrder = normalizeModule(value?.newOrder, defaults.newOrder, "newOrder");
    const tableView = normalizeModule(value?.tableView, defaults.tableView, "tableView");
    return {
        newOrder,
        tableView
    };
}
function getPOSChannelPreferences() {
    return normalizePOSChannelPreferences(appSettings.posChannelPreferences);
}
function updateBillingChannelLabels() {
    const channel = getSaleChannel(selectedPOSChannelKey);
    const label = channel?.label || (orderType === "Dine-in" ? "Dine" : "Takeaway");
    const orderLabel = document.getElementById("orderType");
    if (orderLabel) orderLabel.textContent = label;
    const saleBy = document.getElementById("billingSaleByName");
    if (saleBy) saleBy.textContent = currentOpenOrderData?.order?.server_name || currentUser?.display_name || currentUser?.username || "—";
}
function getStoredOrderSaleChannelKey(order) {
    const saved = String(order?.sales_channel_key || "").trim().toLowerCase();
    if (getSaleChannel(saved)) return saved;
    const type = String(order?.order_type || "").trim();
    const key = type.toLowerCase().replace(/[\s-]+/g, "_");
    return getSaleChannel(key)?.key || POS_CHANNELS.find(channel => channel.orderType === type)?.key || "";
}

function renderBillingSaleChannelOptions() {
    const select = document.getElementById("billingSaleChannel");
    if (!select) return;
    const preferences = getPOSChannelPreferences();
    const modulePrefs = preferences[currentBillingPOSModuleKey] || preferences.newOrder;
    const channels = modulePrefs.channels.length ? [...modulePrefs.channels] : (currentBillingPOSModuleKey === "tableView" ? POS_CHANNELS.filter(channel => channel.orderType === "Dine-in") : POS_CHANNELS).map(channel => channel.key);
    // Existing orders keep their original channel even when it is not a Table View default.
    const savedChannel = currentOpenOrderId ? getStoredOrderSaleChannelKey(currentOpenOrderData?.order) : "";
    if (savedChannel && !channels.includes(savedChannel)) channels.push(savedChannel);
    if (!channels.includes(selectedPOSChannelKey)) {
        selectedPOSChannelKey = channels.includes(modulePrefs.defaultChannel)
            ? modulePrefs.defaultChannel
            : channels[0];
    }
    select.innerHTML = channels.map(key => {
        const channel = getSaleChannel(key);
        return channel ? "<option value=\"" + esc(channel.key) + "\">" + esc(channel.label) + "</option>" : "";
    }).join("");
    if (channels.includes(selectedPOSChannelKey)) select.value = selectedPOSChannelKey;
    else {
        selectedPOSChannelKey = channels.includes(modulePrefs.defaultChannel)
            ? modulePrefs.defaultChannel
            : channels[0];
        select.value = selectedPOSChannelKey;
    }
    updateBillingChannelLabels();
    updateBillingCustomerRequirementUI();
}

function clearNewOrderDraft() {
    cart = [];
    cartItemCancellationReasons = [];
    currentOpenOrderId = null;
    currentOpenOrderData = null;
    resetBillingOverrideFields();
    const saveButton=document.getElementById("saveOrderBtn");if(saveButton)saveButton.textContent="💾 Save Order";
    const orderBadge=document.getElementById("billingOrderState");if(orderBadge)orderBadge.textContent="";

    const clearFields = [
        "tableNumber",
        "billingOrderNotes",
        "billingCustomerNameQuick",
        "billingCustomerPhoneQuick",
        "billingCustomerEmailQuick",
        "billingCustomerGstinQuick",
        "billingCustomerBirthDateQuick",
        "billingCustomerAddressQuick",
        "billingCustomerCityQuick",
        "billingCustomerStateQuick",
        "billingPax",
        "billingDiscountSelect",
        "billingChargeSelect",
        "billingDiscountOverride",
        "billingChargeOverride"
    ];
    clearFields.forEach(id => {
        const field = document.getElementById(id);
        if (field) field.value = "";
    });
    setBillingPaxForTable(null, 1);

    const lookupResults = document.getElementById("billingCustomerLookupResults");
    if (lookupResults) {
        lookupResults.hidden = true;
        lookupResults.innerHTML = "";
    }
    closeBillingCustomerPanel();
    updateCart();
}

function resetBillingOverrideFields(){
    billingDiscountOverridePercent=null;
    billingOverrideBaseline = { discount: null, charge: null };
    billingDiscountSelectionSnapshot = null;
    ["billingDiscountOverride","billingChargeOverride"].forEach(id=>{const input=document.getElementById(id);if(input)input.value="";});
    const discountReason=document.getElementById("billingDiscountReason");
    if(discountReason)discountReason.value="";
}

function setBillingOverrideFieldsFromOrder(order){
    billingDiscountOverridePercent=null;
    const discountInput=document.getElementById("billingDiscountOverride");
    const chargeInput=document.getElementById("billingChargeOverride");
    const hasSavedDiscountRule=Boolean(order?.discount_adjustment_id||order?.marketing_deal_id);
    const manualDiscount=hasSavedDiscountRule?null:Math.max(0,Number(order?.discount||0));
    const hasSavedChargeRule=Boolean(order?.charge_adjustment_id);
    const manualCharge=hasSavedChargeRule?null:Math.max(0,Number(order?.service_charge||0));
    if(discountInput)discountInput.value=manualDiscount>0?manualDiscount.toFixed(2):"";
    if(chargeInput)chargeInput.value=manualCharge>0?manualCharge.toFixed(2):"";
    billingOverrideBaseline={discount:manualDiscount>0?manualDiscount:null,charge:manualCharge>0?manualCharge:null};
}
async function selectBillingSaleChannel(channelKey) {
    const preferences = getPOSChannelPreferences();
    const modulePrefs = preferences[currentBillingPOSModuleKey] || preferences.newOrder;
    const savedChannel = currentOpenOrderId ? getStoredOrderSaleChannelKey(currentOpenOrderData?.order) : "";
    if (!modulePrefs.channels.includes(channelKey) && channelKey !== savedChannel) return;
    const channel = getSaleChannel(channelKey);
    if (!channel) return;
    selectedPOSChannelKey = channelKey;
    const nextOrderType = channelKey === savedChannel ? currentOpenOrderData?.order?.order_type || channel.orderType : channel.orderType;
    if (nextOrderType !== orderType) setOrderType(nextOrderType, true);
    renderBillingSaleChannelOptions();
    renderBillingAdjustmentSelectors();
    await loadMenu();
    const unavailable = cart.filter(entry => {
        const item = currentMenu.find(candidate => Number(candidate.id) === Number(entry.id));
        return item && !isMenuItemAvailableOnSaleChannel(item, channelKey);
    });
    cart = cart.map(entry => {
        const item = currentMenu.find(candidate => Number(candidate.id) === Number(entry.id));
        if (item && !isMenuItemAvailableOnSaleChannel(item, channelKey)) return null;
        const variant = item?.variants?.find(candidate => Number(candidate.id) === Number(entry.variantId));
        const basePrice=item?resolveMenuPrice(item,variant||null):Number(entry.basePrice??entry.price);
        const optionPrice=(entry.options||[]).flatMap(set=>set.options||[]).reduce((sum,option)=>sum+Number(option.price||0),0);
        const itemRule=getSelectedBillingAdjustment(entry.itemDiscountRuleId);
        return item ? { ...entry, basePrice, price: basePrice+optionPrice, itemDiscountRuleId:itemRule?.application_level==="item"?entry.itemDiscountRuleId:null } : entry;
    }).filter(Boolean);
    if (unavailable.length) showProfileToast(unavailable.length === 1 ? `${unavailable[0].name} is unavailable on ${channel.label} and was removed.` : `${unavailable.length} unavailable items were removed for ${channel.label}.`);
    updateCart();
    updateBillingCustomerRequirementUI();
    if (isBillingCustomerInfoRequired()) openBillingCustomerPanel();
}
function currentSaleChannelKey() {
    return selectedPOSChannelKey || POS_CHANNELS.find(channel=>channel.orderType===orderType)?.key || "";
}
function normalizeCustomerInfoRequirements(value = appSettings.customerInfoRequirements) {
    const saved = value && typeof value === "object" ? value : {};
    return Object.fromEntries(POS_CHANNELS.map(channel => [channel.key, saved[channel.key] === "required" ? "required" : "optional"]));
}
function isBillingCustomerInfoRequired(channelKey = currentSaleChannelKey()) {
    return normalizeCustomerInfoRequirements()[channelKey] === "required";
}
function updateBillingCustomerRequirementUI() {
    const required = isBillingCustomerInfoRequired();
    const badge = document.getElementById("billingCustomerRequirementLabel");
    if (badge) badge.textContent = required ? "Required · name + mobile" : "Optional";
    const name = document.getElementById("billingCustomerNameQuick");
    const phone = document.getElementById("billingCustomerPhoneQuick");
    [name, phone].forEach(field => {
        if (!field) return;
        field.required = required;
        field.setAttribute("aria-required", String(required));
    });
    const button = document.querySelector(".billing-customer-open-btn");
    if (button) {
        button.title = required ? "Customer name and mobile number are required for this channel" : "Customer information is optional";
        button.setAttribute("aria-label", required ? "Required customer information" : "Optional customer information");
    }
}
function validateBillingCustomerInfo() {
    if (!isBillingCustomerInfoRequired()) return true;
    const name = document.getElementById("billingCustomerNameQuick");
    const phone = document.getElementById("billingCustomerPhoneQuick");
    const missing = !name?.value.trim() ? name : !phone?.value.trim() ? phone : null;
    if (!missing) return true;
    alert(`Customer name and mobile number are required for ${getSaleChannel(currentSaleChannelKey())?.label || "this sale channel"}.`);
    if (document.querySelector("#new-order .billing-shell")?.classList.contains("customer-step")) missing.focus();
    else openBillingCustomerPanel().then(() => missing.focus());
    return false;
}
function continueFromBillingCustomerPanel() {
    if (!validateBillingCustomerInfo()) return;
    closeBillingCustomerPanel();
}
function normalizeMenuSaleChannelKeys(value) {
    if (value === undefined || value === null) return null;
    let source = value;
    if (typeof source === "string") {
        const raw = source.trim();
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            source = Array.isArray(parsed) ? parsed : [parsed];
        } catch (_) {
            source = [raw];
        }
    }
    if (!Array.isArray(source)) return [];
    return [...new Set(source.map(key => String(key || "").trim().toLowerCase().replace(/[\s-]+/g, "_")).filter(Boolean))];
}
function isMenuItemAvailableOnSaleChannel(item, channelKey = currentSaleChannelKey()) {
    const channels = normalizeMenuSaleChannelKeys(item?.sales_channels);
    return channels === null || channels.includes(String(channelKey).trim().toLowerCase().replace(/[\s-]+/g, "_"));
}
function resolveMenuPrice(item, variant=null) {
    const channel = currentSaleChannelKey();
    const candidates = [
        variant?.channel_prices?.[channel],
        variant?.price,
        item?.channel_prices?.[channel],
        item?.price
    ];
    for (const candidate of candidates) {
        if (candidate === null || candidate === undefined || candidate === "") continue;
        const value = Number(candidate);
        if (Number.isFinite(value) && value >= 0) return value;
    }
    return 0;
}
function repriceCartForCurrentChannel() {
    if (!cart.length || !currentMenu.length) return;
    cart = cart.map(entry => {
        const item = currentMenu.find(candidate => Number(candidate.id) === Number(entry.id));
        if (item && !isMenuItemAvailableOnSaleChannel(item)) return null;
        const variant = item?.variants?.find(candidate => Number(candidate.id) === Number(entry.variantId));
        const basePrice=item?resolveMenuPrice(item,variant||null):Number(entry.basePrice??entry.price);
        const optionPrice=(entry.options||[]).flatMap(set=>set.options||[]).reduce((sum,option)=>sum+Number(option.price||0),0);
        const itemRule=getSelectedBillingAdjustment(entry.itemDiscountRuleId);
        return item ? { ...entry, basePrice, price: basePrice+optionPrice, itemDiscountRuleId:itemRule?.application_level==="item"?entry.itemDiscountRuleId:null } : entry;
    }).filter(Boolean);
    updateCart();
}
function menuTaxLabel(item){ return item?.tax_label || (Number(item?.tax_rate||0) ? `GST ${Number(item.tax_rate)}%` : 'Tax 0%'); }
function getAvailableMenuVariants(item) {
    return Array.isArray(item?.variants)
        ? item.variants.filter(variant => variant && variant.available !== false && variant.available !== 0 && !["false", "0"].includes(String(variant.available).toLowerCase()))
        : [];
}
async function loadMenuOptionSets(){
    if(menuOptionSetsLoaded)return menuOptionSets;
    if(!menuOptionSetsLoadPromise){
        menuOptionSetsLoadPromise=api("/menu-option-sets")
            .then(result=>{
                menuOptionSets=Array.isArray(result?.optionSets)?result.optionSets:[];
                menuOptionSetsLoaded=true;
                return menuOptionSets;
            })
            .finally(()=>{menuOptionSetsLoadPromise=null;});
    }
    return menuOptionSetsLoadPromise;
}
async function selectBillingMenuItem(item) {
    if (!isMenuItemAvailableOnSaleChannel(item)) {
        showProfileToast("This item is not available on the selected sale channel.");
        return;
    }
    if (item?.is_open_item === true || item?.isOpenItem === true) {
        openItemOptionPicker(item);
        return;
    }
    try{
        await loadMenuOptionSets();
    }catch(error){
        console.error("Item options failed:",error);
        showProfileToast("Could not load item choices. Please try again.");
        return;
    }
    openItemOptionPicker(item);
}
function itemOptionSets(item,variant=null){const byId=new Map(menuOptionSets.map(set=>[String(set.id),set]));const ids=[...(Array.isArray(item?.option_set_ids)?item.option_set_ids:[]),...(Array.isArray(variant?.option_set_ids)?variant.option_set_ids:[])];return [...new Set(ids.map(String))].map(id=>byId.get(id)).filter(Boolean);}
function openItemOptionPickerLegacy(item,variant=null){
    const variants=getAvailableMenuVariants(item),chosen=variant||((variants.length===1)?variants[0]:null),modal=document.getElementById('itemOptionsModal');
    if(!modal)return;
    modal.dataset.menuId=String(item.id);modal.dataset.variantId=String(chosen?.id||'');modal.dataset.quantity='1';modal.dataset.detailsOpen='false';modal.dataset.cookingInstruction='';modal.dataset.itemDiscountRuleId='';modal.dataset.isOpenItem=String(item?.is_open_item===true||item?.isOpenItem===true);modal.dataset.openItemName=modal.dataset.isOpenItem?String(item.name||'Open item'):'';modal.dataset.openItemPrice=modal.dataset.isOpenItem?String(resolveMenuPrice(item)):'';
    const instruction=document.getElementById('itemCustomizerInstruction');if(instruction){instruction.value='';instruction.hidden=true;}
    const instructionToggle=document.getElementById('itemCustomizerInstructionToggle');if(instructionToggle){instructionToggle.textContent='＋  Add Cooking Instruction';instructionToggle.setAttribute('aria-expanded','false');}
    const backOrder=document.getElementById('itemCustomizerBackOrder');if(backOrder)backOrder.checked=false;
    const body=document.getElementById('itemOptionsBody');if(body)body.innerHTML='';
    renderItemOptionPicker(item);
    modal.style.display='flex';
}
function closeItemOptions(){document.getElementById('itemOptionsModal')?.style.setProperty('display','none');}
function renderItemOptionPickerLegacy(item){
    const modal=document.getElementById('itemOptionsModal'),body=document.getElementById('itemOptionsBody');
    if(!modal||!body||!item)return;
    const variants=getAvailableMenuVariants(item),variant=variants.find(entry=>String(entry.id)===String(modal.dataset.variantId))||null;
    const selectedOptions=new Set([...body.querySelectorAll('input:checked')].map(input=>String(input.dataset.optionId)));
    const sets=itemOptionSets(item,variant),basePrice=resolveMenuPrice(item,variant),image=item.image_url||item.imageUrl||'';
    modal.dataset.basePrice=String(basePrice);modal.dataset.itemName=variant?`${item.name} — ${variant.name}`:item.name;
    const variantsMarkup=variants.length>1?`<fieldset class="item-option-set item-variant-section"><legend><span class="item-customizer-set-title">Size / variant <small class="required">REQUIRED</small></span><span class="item-option-chevron" aria-hidden="true">⌃</span></legend><div class="item-variant-options">${variants.map(entry=>`<label class="item-variant-choice ${String(entry.id)===String(variant?.id)?'is-selected':''}"><input type="radio" name="itemCustomizerVariant" value="${esc(entry.id)}" ${String(entry.id)===String(variant?.id)?'checked':''}><span><strong>${esc(entry.name)}</strong><small>${esc(entry.unit||item.unit||'ea')}</small></span><b>${money(resolveMenuPrice(item,entry))}</b></label>`).join('')}</div></fieldset>`:'';
    const optionMarkup=sets.length?sets.map(set=>{
        const min=Number(set.minSelections||0),max=Number(set.maxSelections||1);
        const guidance=min?`Required · choose ${min===max?min:`${min}–${max}`}`:`Optional · up to ${max} choice${max===1?'':'s'}`;
        return `<fieldset class="item-option-set"><legend><span>${esc(set.name)}</span><small class="${min?'required':'optional'}">${guidance}</small></legend><div class="item-option-list">${(set.options||[]).map(option=>`<label><input type="${max===1?'radio':'checkbox'}" name="item-option-${esc(set.id)}" data-set-id="${esc(set.id)}" data-option-id="${esc(option.id)}" value="${esc(option.id)}" ${selectedOptions.has(String(option.id))?'checked':''}><span>${esc(option.name)}</span><strong class="${Number(option.price||0)>0?'has-extra':'included'}">${Number(option.price||0)>0?`+ ${money(option.price)}`:'Included'}</strong></label>`).join('')}</div></fieldset>`;
    }).join(''):`<div class="item-customizer-empty">${variants.length>1&&!variant?'Choose a size to see its available options.':'This item has no add-ons. You can add it as is.'}</div>`;
    const title=document.getElementById('itemOptionsTitle');if(title)title.textContent=`Customize ${item.name}`;
    body.innerHTML=`<div class="item-customizer-product"><div class="item-customizer-image">${image?`<img src="${esc(image)}" alt="${esc(item.name)}">`:`<span>${menuIcon(item.category)||'✦'}</span>`}</div><div><span class="menu-eyebrow">${esc(item.category||'MENU ITEM')}</span><h3>${esc(item.name)}</h3>${variant?`<small class="item-customizer-variant-label">${esc(variant.name)}${variant.unit||item.unit?` · ${esc(variant.unit||item.unit)}`:''}</small>`:''}<p>${esc(item.description||'Choose a size and any add-ons for this item.')}</p>${renderMenuItemTagBadges(item.tags,"item-customizer-tags")}<strong>${variant?money(basePrice):variants.length>1?'Choose a size':money(basePrice)}</strong></div></div>${variantsMarkup}${sets.length?`<div class="item-customizer-section item-customizer-option-section"><div class="item-customizer-section-heading"><strong>Customize your item</strong><small>Pick the options you want</small></div>${optionMarkup}</div>`:optionMarkup}`;
    body.onchange=event=>{
        const variantInput=event.target.closest('input[name="itemCustomizerVariant"]');
        if(variantInput){modal.dataset.variantId=String(variantInput.value);renderItemOptionPicker(item);return;}
        updateItemOptionsTotal();
    };
    document.getElementById('itemOptionsQuantity').textContent=String(Math.max(1,Number(modal.dataset.quantity)||1));
    const addButton=document.getElementById('confirmItemOptionsButton');
    if(addButton)addButton.disabled=variants.length>1&&!variant;
    updateItemOptionsTotal();
}
function adjustItemOptionsQuantityLegacy(change){
    const modal=document.getElementById('itemOptionsModal');if(!modal)return;
    modal.dataset.quantity=String(Math.max(1,Math.min(999,(Number(modal.dataset.quantity)||1)+Number(change||0))));
    const quantity=document.getElementById('itemOptionsQuantity');if(quantity)quantity.textContent=modal.dataset.quantity;
    updateItemOptionsTotal();
}
function updateItemOptionsTotalLegacy(){
    const modal=document.getElementById('itemOptionsModal'),total=document.getElementById('itemOptionsTotal');if(!modal||!total)return;
    const base=Number(modal.dataset.basePrice||0),extra=[...document.querySelectorAll('#itemOptionsBody input:checked[data-option-id]')].reduce((sum,input)=>{
        const option=itemOptionSets(currentMenu.find(item=>Number(item.id)===Number(modal.dataset.menuId)),currentMenu.find(item=>Number(item.id)===Number(modal.dataset.menuId))?.variants?.find(v=>String(v.id)===String(modal.dataset.variantId))).flatMap(set=>set.options||[]).find(entry=>String(entry.id)===String(input.dataset.optionId));
        return sum+Number(option?.price||0);
    },0);
    total.textContent=money((base+extra)*Math.max(1,Number(modal.dataset.quantity)||1));
}
function confirmItemOptionsLegacy(){
    const modal=document.getElementById('itemOptionsModal'),menuId=Number(modal?.dataset.menuId),item=currentMenu.find(candidate=>Number(candidate.id)===menuId),variant=item?.variants?.find(candidate=>String(candidate.id)===modal?.dataset.variantId),selected=[...document.querySelectorAll('#itemOptionsBody input:checked[data-option-id]')],sets=itemOptionSets(item,variant),selections=[];
    if(getAvailableMenuVariants(item).length>1&&!variant)return alert('Choose a size or variant before adding this item.');
    for(const set of sets){const chosen=selected.filter(input=>String(input.dataset.setId)===String(set.id)),min=Number(set.minSelections||0),max=Number(set.maxSelections||1);if(chosen.length<min||chosen.length>max)return alert(`Choose ${min===max?min:`${min} to ${max}`} option${max===1?'':'s'} for ${set.name}.`);if(chosen.length)selections.push({setId:String(set.id),setName:set.name,options:chosen.map(input=>{const option=(set.options||[]).find(value=>String(value.id)===input.dataset.optionId);return {id:String(option.id),name:option.name,price:Number(option.price||0)};})});}
    const basePrice=Number(modal.dataset.basePrice||0),extra=selections.flatMap(set=>set.options).reduce((sum,option)=>sum+Number(option.price||0),0);
    addToCart(menuId,modal.dataset.itemName,basePrice+extra,item,variant,selections,basePrice,Number(modal.dataset.quantity)||1);closeItemOptions();
}

function openItemOptionPicker(item,variant=null){
    const variants=getAvailableMenuVariants(item),chosen=variant||((variants.length===1)?variants[0]:null),modal=document.getElementById('itemOptionsModal');
    if(!modal)return;
    modal.dataset.menuId=String(item.id);modal.dataset.variantId=String(chosen?.id||'');modal.dataset.quantity='1';modal.dataset.detailsOpen='false';modal.dataset.cookingInstruction='';modal.dataset.itemDiscountRuleId='';modal.dataset.isOpenItem=String(item?.is_open_item===true||item?.isOpenItem===true);modal.dataset.openItemName=modal.dataset.isOpenItem?String(item.name||'Open item'):'';modal.dataset.openItemPrice=modal.dataset.isOpenItem?String(resolveMenuPrice(item)):'';
    const nameTitle=document.getElementById('itemOptionsTitle'),nameEdit=document.getElementById('itemOptionsOpenNameEdit'),nameInput=document.getElementById('itemOptionsOpenName'),nameActions=document.getElementById('itemOptionsOpenNameActions');if(nameTitle)nameTitle.hidden=false;if(nameEdit)nameEdit.hidden=true;if(nameInput)nameInput.hidden=true;if(nameActions)nameActions.hidden=true;
    const priceDisplay=document.getElementById('itemOptionsOpenPriceDisplay'),priceEditor=document.getElementById('itemOptionsOpenPriceEditor');if(priceDisplay)priceDisplay.hidden=false;if(priceEditor)priceEditor.hidden=true;
    const instruction=document.getElementById('itemCustomizerInstruction');if(instruction){instruction.value='';instruction.hidden=true;}
    const instructionToggle=document.getElementById('itemCustomizerInstructionToggle');if(instructionToggle){instructionToggle.textContent='＋  Add Cooking Instruction';instructionToggle.setAttribute('aria-expanded','false');}
    const backOrder=document.getElementById('itemCustomizerBackOrder');if(backOrder)backOrder.checked=false;
    const discount=document.getElementById('itemCustomizerDiscount');if(discount)discount.hidden=true;
    const body=document.getElementById('itemOptionsBody');if(body)body.innerHTML='';
    renderItemOptionPicker(item);modal.style.display='flex';
}
function renderItemOptionPicker(item){
    const modal=document.getElementById('itemOptionsModal'),body=document.getElementById('itemOptionsBody');if(!modal||!body||!item)return;
    const isOpenItem=modal.dataset.isOpenItem==='true',variants=isOpenItem?[]:getAvailableMenuVariants(item),variant=variants.find(entry=>String(entry.id)===String(modal.dataset.variantId))||null,sets=isOpenItem?[]:itemOptionSets(item,variant),basePrice=isOpenItem?Math.max(0,Number(modal.dataset.openItemPrice)||0):resolveMenuPrice(item,variant),image=item.image_url||item.imageUrl||'';
    const selectedOptions=new Set([...body.querySelectorAll('input:checked[data-option-id]')].map(input=>String(input.dataset.optionId)));
    modal.dataset.basePrice=String(basePrice);modal.dataset.itemName=isOpenItem?String(modal.dataset.openItemName||item.name):variant?`${item.name} — ${variant.name}`:item.name;
    const title=document.getElementById('itemOptionsTitle');if(title){title.textContent=isOpenItem?String(modal.dataset.openItemName||item.name||'Open item'):`Customise ${item.name}`;title.hidden=false;}
    const openName=document.getElementById('itemOptionsOpenName'),nameEdit=document.getElementById('itemOptionsOpenNameEdit'),nameActions=document.getElementById('itemOptionsOpenNameActions');if(openName){openName.hidden=true;openName.value=isOpenItem?String(modal.dataset.openItemName||item.name||''):'';}if(nameEdit)nameEdit.hidden=!isOpenItem;if(nameActions)nameActions.hidden=true;
    const mark=document.getElementById('itemOptionsNature');if(mark){const tags=(Array.isArray(item.tags)?item.tags:[]).map(tag=>String(tag).toLowerCase().replace(/[\s_-]+/g,'')),nonVeg=tags.some(tag=>tag.includes('nonveg')||tag.includes('egg'))||String(item.nature||'').toLowerCase().includes('non-veg'),veg=tags.some(tag=>tag==='veg'||tag==='vegetarian');mark.hidden=!(nonVeg||veg);mark.classList.toggle('is-non-veg',nonVeg);mark.setAttribute('aria-label',nonVeg?'Non-vegetarian item':'Vegetarian item');}
    const variantsMarkup=variants.length>1?`<fieldset class="item-option-set item-variant-section"><legend><span class="item-customizer-set-title">Quantity <small class="required">REQUIRED</small></span><span class="item-option-chevron" aria-hidden="true">⌃</span></legend><div class="item-variant-options">${variants.map(entry=>`<label class="item-variant-choice ${String(entry.id)===String(variant?.id)?'is-selected':''}"><input type="radio" name="itemCustomizerVariant" value="${esc(entry.id)}" ${String(entry.id)===String(variant?.id)?'checked':''}><span><strong>${esc(entry.name)}</strong><small>${esc(entry.unit||item.unit||'ea')}</small></span><b>${money(resolveMenuPrice(item,entry))}</b></label>`).join('')}</div></fieldset>`:'';
    const optionMarkup=sets.map(set=>{const min=Number(set.minSelections||0),max=Number(set.maxSelections||1),selectedCount=(set.options||[]).filter(option=>selectedOptions.has(String(option.id))).length;return `<fieldset class="item-option-set" data-set-id="${esc(set.id)}" data-max-selections="${max}"><legend><span class="item-customizer-set-title">${esc(set.name)} <small class="item-option-count">${selectedCount}/${max}</small></span><small class="${min?'required':'optional'}">${min?'REQUIRED':'OPTIONAL'}</small><span class="item-option-chevron" aria-hidden="true">⌃</span></legend><div class="item-option-list">${(set.options||[]).map(option=>`<label><span class="item-customizer-option-mark" aria-hidden="true"></span><span class="item-customizer-option-copy">${esc(option.name)}<small>${Number(option.price||0)>0?`+ ${money(option.price)}`:'Included'}</small></span><input type="${max===1?'radio':'checkbox'}" name="item-option-${esc(set.id)}" data-set-id="${esc(set.id)}" data-option-id="${esc(option.id)}" value="${esc(option.id)}" ${selectedOptions.has(String(option.id))?'checked':''}></label>`).join('')}</div></fieldset>`;}).join('');
    const selectedAddonTotal=[...body.querySelectorAll('input:checked[data-option-id]')].reduce((sum,input)=>sum+Number(sets.flatMap(set=>set.options||[]).find(option=>String(option.id)===String(input.dataset.optionId))?.price||0),0);
    body.innerHTML=`<div class="item-customizer-rate-row"><span>Rate: <strong id="itemOptionsRate">${money(basePrice)}</strong></span><span>Item Price: <strong id="itemOptionsUnitPrice">${variants.length>1&&!variant?'Choose a size':money(basePrice+selectedAddonTotal)}</strong></span></div>${variantsMarkup}${optionMarkup}`;
    if(isOpenItem){const rateRow=body.querySelector('.item-customizer-rate-row');if(rateRow){rateRow.classList.add('open-item-customizer-rate');rateRow.innerHTML=`<span id="itemOptionsOpenPriceDisplay" class="open-item-price-display">Rate: <strong id="itemOptionsRate">${money(basePrice)}</strong><button type="button" class="open-item-edit-button" title="Edit item price" aria-label="Edit item price" onclick="beginOpenItemCustomizerEdit('price')">✎</button></span><span id="itemOptionsOpenPriceEditor" class="open-item-price-editor" hidden><label for="itemOptionsOpenPrice">Rate <input id="itemOptionsOpenPrice" type="number" min="0" step="0.01" value="${esc(String(modal.dataset.openItemPrice??basePrice))}" aria-label="Open item price"></label><button type="button" class="open-item-edit-save" title="Save item price" aria-label="Save item price" onclick="finishOpenItemCustomizerEdit('price',true)">✓</button><button type="button" class="open-item-edit-cancel" title="Cancel item price edit" aria-label="Cancel item price edit" onclick="finishOpenItemCustomizerEdit('price',false)">✕</button></span><span>Item Price: <strong id="itemOptionsUnitPrice">${money(basePrice+selectedAddonTotal)}</strong></span>`;}const openPrice=document.getElementById('itemOptionsOpenPrice');if(openPrice)openPrice.oninput=()=>updateOpenItemCustomizerField('price',openPrice.value);}
    const discountSelect=document.getElementById('itemCustomizerDiscount');if(discountSelect){const rules=availableItemDiscountRules();discountSelect.innerHTML=`<option value="">No item discount</option>${rules.map(rule=>`<option value="${esc(rule.id)}">${esc(rule.name)} · ${rule.calculation==='percent'?`${esc(rule.value)}%`:money(rule.value)}</option>`).join('')}`;discountSelect.value=modal.dataset.itemDiscountRuleId||'';discountSelect.onchange=()=>{modal.dataset.itemDiscountRuleId=discountSelect.value;updateItemOptionsTotal();};}
    body.onchange=event=>{if(event.target.matches('input[name="itemCustomizerVariant"]')){modal.dataset.variantId=String(event.target.value);renderItemOptionPicker(item);return;}body.querySelectorAll('.item-option-set[data-set-id]').forEach(section=>{const chosen=section.querySelectorAll('input[data-set-id]:checked').length,count=section.querySelector('.item-option-count');if(count)count.textContent=`${chosen}/${section.dataset.maxSelections||1}`;});updateItemOptionsTotal();};
    body.onclick=event=>{const caret=event.target.closest('.item-option-chevron');if(!caret)return;const section=caret.closest('.item-option-set');if(!section)return;section.classList.toggle('is-collapsed');caret.textContent=section.classList.contains('is-collapsed')?'⌄':'⌃';};
    const instruction=document.getElementById('itemCustomizerInstruction');if(instruction){instruction.value=modal.dataset.cookingInstruction||'';instruction.oninput=()=>{modal.dataset.cookingInstruction=instruction.value.slice(0,250);};}
    document.getElementById('itemOptionsQuantity').textContent=String(Math.max(1,Number(modal.dataset.quantity)||1));
    const addButton=document.getElementById('confirmItemOptionsButton');if(addButton)addButton.disabled=variants.length>1&&!variant;
    updateItemOptionsTotal();
}
function toggleItemCustomizerInstruction(){const input=document.getElementById('itemCustomizerInstruction'),button=document.getElementById('itemCustomizerInstructionToggle');if(!input||!button)return;input.hidden=!input.hidden;button.setAttribute('aria-expanded',String(!input.hidden));button.textContent=input.hidden?'＋  Add Cooking Instruction':'−  Hide Cooking Instruction';if(!input.hidden)input.focus();}
function toggleItemCustomizerDiscount(){const select=document.getElementById('itemCustomizerDiscount');if(!select)return;if(!availableItemDiscountRules().length){showProfileToast('No item level discounts are set up for this sale channel.');return;}select.hidden=!select.hidden;if(!select.hidden)select.focus();}
function adjustItemOptionsQuantity(change){const modal=document.getElementById('itemOptionsModal');if(!modal)return;modal.dataset.quantity=String(Math.max(1,Math.min(999,(Number(modal.dataset.quantity)||1)+Number(change||0))));const quantity=document.getElementById('itemOptionsQuantity');if(quantity)quantity.textContent=modal.dataset.quantity;updateItemOptionsTotal();}
function beginOpenItemCustomizerEdit(field){const modal=document.getElementById('itemOptionsModal');if(!modal||modal.dataset.isOpenItem!=='true')return;if(field==='name'){const title=document.getElementById('itemOptionsTitle'),edit=document.getElementById('itemOptionsOpenNameEdit'),input=document.getElementById('itemOptionsOpenName'),actions=document.getElementById('itemOptionsOpenNameActions');if(!title||!edit||!input||!actions)return;input.value=modal.dataset.openItemName||'';title.hidden=true;edit.hidden=true;input.hidden=false;actions.hidden=false;input.focus();input.select();return;}if(field==='price'){const display=document.getElementById('itemOptionsOpenPriceDisplay'),editor=document.getElementById('itemOptionsOpenPriceEditor'),input=document.getElementById('itemOptionsOpenPrice');if(!display||!editor||!input)return;input.value=modal.dataset.openItemPrice??modal.dataset.basePrice??'0';display.hidden=true;editor.hidden=false;input.focus();input.select();}}
function finishOpenItemCustomizerEdit(field,save=true){const modal=document.getElementById('itemOptionsModal');if(!modal||modal.dataset.isOpenItem!=='true')return;if(field==='name'){const title=document.getElementById('itemOptionsTitle'),edit=document.getElementById('itemOptionsOpenNameEdit'),input=document.getElementById('itemOptionsOpenName'),actions=document.getElementById('itemOptionsOpenNameActions');if(!title||!edit||!input||!actions)return;if(save){const name=String(input.value||'').trim().slice(0,160);if(!name)return alert('Enter an item name.');modal.dataset.openItemName=name;modal.dataset.itemName=name;title.textContent=name;}else input.value=modal.dataset.openItemName||'';title.hidden=false;edit.hidden=false;input.hidden=true;actions.hidden=true;return;}if(field==='price'){const display=document.getElementById('itemOptionsOpenPriceDisplay'),editor=document.getElementById('itemOptionsOpenPriceEditor'),input=document.getElementById('itemOptionsOpenPrice');if(!display||!editor||!input)return;if(save){const raw=String(input.value??'').trim(),price=Number(raw);if(!raw||!Number.isFinite(price)||price<0)return alert('Enter a valid item price.');modal.dataset.openItemPrice=String(price);modal.dataset.basePrice=String(price);}else{input.value=modal.dataset.openItemPrice||'0';modal.dataset.basePrice=modal.dataset.openItemPrice||'0';}display.hidden=false;editor.hidden=true;updateItemOptionsTotal();}}
function updateOpenItemCustomizerField(field,value){const modal=document.getElementById('itemOptionsModal');if(!modal||modal.dataset.isOpenItem!=='true'||field!=='price')return;const raw=String(value??'').trim();if(!raw)return;const price=Number(raw);if(!Number.isFinite(price)||price<0)return;modal.dataset.basePrice=String(price);updateItemOptionsTotal();}
function updateItemOptionsTotal(){
    const modal=document.getElementById('itemOptionsModal'),total=document.getElementById('itemOptionsTotal');if(!modal||!total)return;
    const item=currentMenu.find(entry=>Number(entry.id)===Number(modal.dataset.menuId)),variant=item?.variants?.find(entry=>String(entry.id)===String(modal.dataset.variantId))||null,sets=itemOptionSets(item,variant),base=Number(modal.dataset.basePrice||0),extra=[...document.querySelectorAll('#itemOptionsBody input:checked[data-option-id]')].reduce((sum,input)=>sum+Number(sets.flatMap(set=>set.options||[]).find(option=>String(option.id)===String(input.dataset.optionId))?.price||0),0),quantity=Math.max(1,Number(modal.dataset.quantity)||1),gross=(base+extra)*quantity,rate=appSettings.gstCalculationEnabled===false?0:Math.max(0,Number(item?.tax_rate??appSettings.gstRate??0)),net=appSettings.gstCalculationEnabled!==false&&item?.tax_mode==='inclusive'&&rate?gross/(1+rate/100):gross,rule=getSelectedBillingAdjustment(modal.dataset.itemDiscountRuleId),rawDiscount=rule?.calculation==='percent'?net*Math.max(0,Number(rule.value||0))/100:Math.max(0,Number(rule?.value||0))*quantity;
    total.textContent=money(Math.max(0,gross-Math.min(net,rawDiscount)));
    const rateLabel=document.getElementById('itemOptionsRate');if(rateLabel)rateLabel.textContent=money(base);
    const unitLabel=document.getElementById('itemOptionsUnitPrice');if(unitLabel)unitLabel.textContent=Array.isArray(item?.variants)&&item.variants.length>1&&!variant?'Choose a size':money(base+extra);
}
function confirmItemOptions(){
    const modal=document.getElementById('itemOptionsModal'),menuId=Number(modal?.dataset.menuId),item=currentMenu.find(candidate=>Number(candidate.id)===menuId),variant=item?.variants?.find(candidate=>String(candidate.id)===modal?.dataset.variantId),selected=[...document.querySelectorAll('#itemOptionsBody input:checked[data-option-id]')],sets=modal?.dataset.isOpenItem==='true'?[]:itemOptionSets(item,variant),selections=[];
    if(modal?.dataset.isOpenItem==='true'){const name=String(document.getElementById('itemOptionsOpenName')?.value||'').trim().slice(0,160),rawPrice=String(document.getElementById('itemOptionsOpenPrice')?.value??'').trim(),price=Number(rawPrice);if(!name)return alert('Enter an item name before adding it to the bill.');if(!rawPrice||!Number.isFinite(price)||price<0)return alert('Enter a valid item price before adding it to the bill.');modal.dataset.openItemName=name;modal.dataset.itemName=name;modal.dataset.openItemPrice=String(price);modal.dataset.basePrice=String(price);}
    if(getAvailableMenuVariants(item).length>1&&!variant)return alert('Choose a size or variant before adding this item.');
    for(const set of sets){const chosen=selected.filter(input=>String(input.dataset.setId)===String(set.id)),min=Number(set.minSelections||0),max=Number(set.maxSelections||1);if(chosen.length<min||chosen.length>max)return alert(`Choose ${min===max?min:`${min} to ${max}`} option${max===1?'':'s'} for ${set.name}.`);if(chosen.length)selections.push({setId:String(set.id),setName:set.name,options:chosen.map(input=>{const option=(set.options||[]).find(value=>String(value.id)===input.dataset.optionId);return {id:String(option.id),name:option.name,price:Number(option.price||0)};})});}
    const instruction=String(document.getElementById('itemCustomizerInstruction')?.value||'').trim().slice(0,250);if(instruction)selections.push({setId:'__slash_custom_instruction__',setName:'Cooking Instruction',options:[{id:`instruction_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,7)}`,name:instruction,price:0}]});
    if(document.getElementById('itemCustomizerBackOrder')?.checked)selections.push({setId:'__slash_back_order__',setName:'Order Handling',options:[{id:'back_order',name:'Back Order',price:0}]});
    const basePrice=Number(modal.dataset.basePrice||0),extra=selections.flatMap(set=>set.options).reduce((sum,option)=>sum+Number(option.price||0),0);
    addToCart(menuId,modal.dataset.itemName,basePrice+extra,item,variant,selections,basePrice,Number(modal.dataset.quantity)||1,modal.dataset.itemDiscountRuleId);closeItemOptions();
}

async function openBillingCustomerPanel() {
    document.querySelector("#new-order .billing-shell")?.classList.add("customer-step");
    document.querySelectorAll(".billing-customer-open-btn").forEach(button => button.setAttribute("aria-expanded", "true"));
    document.getElementById("billingCustomerPhoneQuick")?.focus();
    if (!Array.isArray(currentCustomers) || currentCustomers.length === 0) await loadCustomers();
}

function closeBillingCustomerPanel() {
    document.querySelector("#new-order .billing-shell")?.classList.remove("customer-step");
    document.querySelectorAll(".billing-customer-open-btn").forEach(button => button.setAttribute("aria-expanded", "false"));
}

function setBillingCustomerLookupMode(mode, selectedButton) {
    const input = document.getElementById("billingCustomerPhoneQuick");
    const label = document.querySelector(".billing-customer-phone-label");
    const countryCode = document.querySelector(".billing-country-code");
    document.querySelectorAll(".billing-customer-mode").forEach(button => button.classList.toggle("active", button === selectedButton));
    const isId = mode === "id";
    if (input) {
        input.type = isId ? "text" : "tel";
        input.value = "";
        input.placeholder = isId ? "Search customer ID" : "Search customer mobile number";
        input.focus();
    }
    if (label) label.textContent = isId ? "Customer ID" : "Mobile Number";
    if (countryCode) countryCode.hidden = isId;
    const results = document.getElementById("billingCustomerLookupResults");
    if (results) {
        results.hidden = true;
        results.innerHTML = "";
    }
}

function searchBillingCustomers(query) {
    const results = document.getElementById("billingCustomerLookupResults");
    if (!results) return;
    const mode = document.querySelector(".billing-customer-mode.active")?.dataset.lookupMode || "phone";
    const rawQuery = String(query || "").trim();
    const searchValue = mode === "phone" ? rawQuery.replace(/\D/g, "") : rawQuery.toLowerCase();
    if (!searchValue) {
        results.hidden = true;
        results.innerHTML = "";
        return;
    }
    const matches = (Array.isArray(currentCustomers) ? currentCustomers : []).filter(customer => {
        if (mode === "id") return String(customer.id || "").toLowerCase().includes(searchValue);
        return String(customer.phone || "").replace(/\D/g, "").includes(searchValue);
    }).slice(0, 6);
    results.innerHTML = matches.length
        ? matches.map(customer => `<button type="button" class="billing-customer-result" role="option" data-customer-id="${esc(customer.id)}"><strong>${esc(customer.name)}</strong><span>${esc(customer.phone || "")}</span></button>`).join("")
        : `<div class="billing-customer-no-results" role="status">No matching customer. Enter the customer's details below to add them to this order.</div>`;
    results.hidden = false;
    results.querySelectorAll("[data-customer-id]").forEach(button => {
        button.addEventListener("click", () => {
            const customer = currentCustomers.find(entry => String(entry.id) === button.dataset.customerId);
            if (!customer) return;
            const phoneMode = document.querySelector('.billing-customer-mode[data-lookup-mode="phone"]');
            if (phoneMode) setBillingCustomerLookupMode("phone", phoneMode);
            const phone = document.getElementById("billingCustomerPhoneQuick");
            const name = document.getElementById("billingCustomerNameQuick");
            const email = document.getElementById("billingCustomerEmailQuick");
            if (phone) phone.value = customer.phone || "";
            if (name) name.value = customer.name || "";
            if (email) email.value = customer.email || "";
            fillBillingCustomerFields(customer);
            results.hidden = true;
            results.innerHTML = "";
        });
    });
}

function getBillingCustomerDetails() {
    const value = id => document.getElementById(id)?.value.trim() || "";
    return {
        name: value("billingCustomerNameQuick"),
        phone: value("billingCustomerPhoneQuick"),
        email: value("billingCustomerEmailQuick"),
        gstin: value("billingCustomerGstinQuick"),
        birthDate: value("billingCustomerBirthDateQuick"),
        address: value("billingCustomerAddressQuick"),
        city: value("billingCustomerCityQuick"),
        state: value("billingCustomerStateQuick")
    };
}

function fillBillingCustomerFields(customer = {}) {
    const fields = {
        billingCustomerGstinQuick: customer.gstin || customer.customer_gstin,
        billingCustomerBirthDateQuick: (customer.birth_date || customer.customer_birth_date) ? String(customer.birth_date || customer.customer_birth_date).slice(0, 10) : "",
        billingCustomerAddressQuick: customer.address || customer.customer_address,
        billingCustomerCityQuick: customer.city || customer.customer_city,
        billingCustomerStateQuick: customer.state || customer.customer_state
    };
    Object.entries(fields).forEach(([id, value]) => {
        const field = document.getElementById(id);
        if (field) field.value = value || "";
    });
}

let menuCategories=[];
let selectedBillingMenuAccountId="all";
let currentMenuCategoryImageData=null;
let pendingMenuCategoryImageBlob=null;
let menuCategoryImagePreviewUrl=null;
let menuCategoryImageWasCleared=false;
function normalizeMenuAccounts(value=appSettings.menuAccounts){
    const seenIds=new Set(),seenNames=new Set();
    const accounts=(Array.isArray(value)?value:[]).map(account=>({
        id:String(account?.id||"").trim().slice(0,80),
        name:String(account?.name||"").trim().slice(0,80),
        categoryIds:[...new Set((Array.isArray(account?.categoryIds)?account.categoryIds:[]).map(id=>String(id||"").trim()).filter(id=>/^\d+$/.test(id)))].slice(0,500)
    })).filter(account=>{
        const key=account.name.toLocaleLowerCase();
        if(!account.id||!account.name||seenIds.has(account.id)||seenNames.has(key))return false;
        seenIds.add(account.id);seenNames.add(key);return true;
    }).slice(0,100);
    const assignedCategoryIds=new Set();
    accounts.forEach(account=>{
        account.categoryIds=account.categoryIds.filter(id=>{
            if(assignedCategoryIds.has(id))return false;
            assignedCategoryIds.add(id);return true;
        });
    });
    return accounts;
}
function menuAccountsHaveDuplicateCategories(value=appSettings.menuAccounts){
    const assigned=new Set();
    for(const account of Array.isArray(value)?value:[]){
        for(const id of Array.isArray(account?.categoryIds)?account.categoryIds:[]){
            const categoryId=String(id||"").trim();
            if(!/^\d+$/.test(categoryId))continue;
            if(assigned.has(categoryId))return true;
            assigned.add(categoryId);
        }
    }
    return false;
}
function renderMenuAccountCategoryChoices(selectedIds=[]){
    const container=document.getElementById("menuAccountCategoryOptions");
    if(!container)return;
    const selected=new Set((Array.isArray(selectedIds)?selectedIds:[]).map(String));
    const categories=Array.isArray(menuCategories)?menuCategories:[];
    if(!categories.length){container.innerHTML='<div class="menu-account-empty">Create menu categories before mapping them to an account.</div>';updateMenuAccountCategorySummary();return;}
    const editingId=document.getElementById("menuAccountEditingId")?.value||"";
    const accounts=normalizeMenuAccounts(appSettings.menuAccounts);
    container.innerHTML=categories.map(category=>{
        const owner=accounts.find(account=>account.id!==editingId&&account.categoryIds.includes(String(category.id)));
        const note=owner?`Assigned to ${esc(owner.name)}`:category.active===false?"Inactive":"";
        return `<label class="menu-account-category-option${owner?" is-assigned":""}"><input type="checkbox" data-menu-account-category value="${esc(category.id)}" onchange="updateMenuAccountCategorySummary()" ${selected.has(String(category.id))?"checked":""} ${owner?"disabled": ""}><span><strong>${esc(category.name)}</strong>${note?`<small>${note}</small>`:""}</span></label>`;
    }).join("");
    updateMenuAccountCategorySummary();
}
function updateMenuAccountCategorySummary(){
    const summary=document.getElementById("menuAccountCategorySummary");
    if(!summary)return;
    const checked=[...document.querySelectorAll("[data-menu-account-category]:checked")];
    summary.textContent=checked.length?`${checked.length} ${checked.length===1?"category":"categories"} selected`:"Select the categories included in this account.";
}
function renderMenuAccountsMaster(){
    appSettings.menuAccounts=normalizeMenuAccounts(appSettings.menuAccounts);
    const list=document.getElementById("menuAccountsList");
    setText("menuAccountCount",appSettings.menuAccounts.length);
    if(list){
        list.innerHTML=appSettings.menuAccounts.length?appSettings.menuAccounts.map(account=>{
            const mapped=account.categoryIds.map(id=>menuCategories.find(category=>String(category.id)===id)?.name).filter(Boolean);
            const categoryMarkup=mapped.length?mapped.map(name=>`<span class="menu-account-category-chip">${esc(name)}</span>`).join(""):'<small class="menu-account-unmapped">No categories mapped</small>';
            return `<article class="menu-account-card"><div class="menu-account-card-main"><span class="menu-account-mark" aria-hidden="true">${esc(account.name.charAt(0).toLocaleUpperCase())}</span><div><strong>${esc(account.name)}</strong><small>${mapped.length} ${mapped.length===1?"category":"categories"}</small><div class="menu-account-card-categories">${categoryMarkup}</div></div></div><div class="table-actions"><button type="button" onclick="editMenuAccount('${esc(account.id)}')">✏️ Edit</button><button type="button" onclick="deleteMenuAccount('${esc(account.id)}')">🗑️ Delete</button></div></article>`;
        }).join(""):'<div class="menu-account-empty">No menu accounts yet. Create one, such as Italian, then map its categories.</div>';
    }
    const editingId=document.getElementById("menuAccountEditingId")?.value||"";
    if(!editingId)renderMenuAccountCategoryChoices([]);
    const button=document.getElementById("menuAccountSaveButton");
    if(button)button.textContent=editingId?"Save account changes":"Create account";
    const cancel=document.getElementById("menuAccountCancelButton");
    if(cancel)cancel.hidden=!editingId;
}
function resetMenuAccountForm(){
    const id=document.getElementById("menuAccountEditingId"),name=document.getElementById("menuAccountName");
    if(id)id.value="";if(name)name.value="";
    renderMenuAccountsMaster();
}
function editMenuAccount(id){
    const account=appSettings.menuAccounts.find(entry=>entry.id===String(id));
    if(!account)return;
    document.getElementById("menuAccountEditingId").value=account.id;
    document.getElementById("menuAccountName").value=account.name;
    renderMenuAccountCategoryChoices(account.categoryIds);
    const button=document.getElementById("menuAccountSaveButton");if(button)button.textContent="Save account changes";
    const cancel=document.getElementById("menuAccountCancelButton");if(cancel)cancel.hidden=false;
    document.getElementById("menuAccountName")?.focus();
}
async function persistMenuAccounts(){
    appSettings.menuAccounts=normalizeMenuAccounts(appSettings.menuAccounts);
    const response=await api("/settings",{method:"PUT",body:JSON.stringify({menuAccounts:appSettings.menuAccounts})});
    if(Array.isArray(response?.settings?.menuAccounts))appSettings.menuAccounts=normalizeMenuAccounts(response.settings.menuAccounts);
    try{localStorage.setItem(settingsLocalStorageKey(),JSON.stringify(appSettings));}catch(_){}
}
async function saveMenuAccount(){
    const id=String(document.getElementById("menuAccountEditingId")?.value||"");
    const name=String(document.getElementById("menuAccountName")?.value||"").trim().slice(0,80);
    const categoryIds=[...document.querySelectorAll("[data-menu-account-category]:checked")].map(input=>String(input.value));
    if(!name)return alert("Enter an account name.");
    if(!categoryIds.length)return alert("Select at least one menu category for this account.");
    if(appSettings.menuAccounts.some(account=>account.name.toLocaleLowerCase()===name.toLocaleLowerCase()&&account.id!==id))return alert("A menu account with this name already exists.");
    const previous=appSettings.menuAccounts;
    const account={id:id||`menu_account_${Date.now()}_${Math.random().toString(36).slice(2,9)}`,name,categoryIds};
    appSettings.menuAccounts=id?previous.map(entry=>entry.id===id?account:entry):[...previous,account];
    if(appSettings.menuAccounts.length>100){appSettings.menuAccounts=previous;return alert("You can create up to 100 menu accounts.");}
    try{
        await persistMenuAccounts();
        resetMenuAccountForm();
        renderBillingMenuAccountSelect();
        await loadMenu();
    }catch(error){appSettings.menuAccounts=previous;alert(error.message||"Could not save the menu account.");}
}
async function deleteMenuAccount(id){
    const account=appSettings.menuAccounts.find(entry=>entry.id===String(id));
    if(!account||!confirm(`Delete the “${account.name}” menu account? Categories and menu items will not be deleted.`))return;
    const previous=appSettings.menuAccounts;
    appSettings.menuAccounts=previous.filter(entry=>entry.id!==account.id);
    if(selectedBillingMenuAccountId===account.id)selectedBillingMenuAccountId="all";
    try{await persistMenuAccounts();renderMenuAccountsMaster();renderBillingMenuAccountSelect();await loadMenu();}
    catch(error){appSettings.menuAccounts=previous;renderMenuAccountsMaster();alert(error.message||"Could not delete the menu account.");}
}
async function loadMenuCategories(){
    try{
        menuCategories=await loadMenuCategoryData();
        renderMenuCategoryMaster();
        populateMenuCategorySelect();
        setText('menuCategoryCount',menuCategories.length);
        return menuCategories;
    }catch(e){
        console.error('Load menu categories failed:',e);
        menuCategories=[];
        return [];
    }
}
function populateMenuCategorySelect(selected=''){
    const select=document.getElementById('menuCategory');
    if(!select)return;
    select.innerHTML='<option value="">Select category</option>'+menuCategories.filter(c=>c.active!==false).map(c=>`<option value="${esc(c.name)}">${esc(c.name)}</option>`).join('');
    if(selected)select.value=String(selected);
}
function renderMenuCategoryMaster(){
    const grid=document.getElementById('menuCategoryMasterGrid');
    const list=document.getElementById('menuCategoryMasterList');
    const renderRows=items=>items.length?items.map(c=>`<div class="menu-category-master-row"><div class="menu-category-master-identity"><span class="menu-category-master-thumb">${c.image_url?`<img src="${esc(c.image_url)}" alt="" loading="lazy" decoding="async">`:'▦'}</span><div><strong>${esc(c.name)}</strong><small>Sort ${Number(c.sort_order||0)} · ${c.active?'Active':'Inactive'}</small></div></div><div class="table-actions"><button type="button" onclick="editMenuCategory(${c.id})">✏️ Edit</button><button type="button" onclick="toggleMenuCategory(${c.id})">${c.active?'Disable':'Enable'}</button><button type="button" onclick="deleteMenuCategory(${c.id})">🗑️ Delete</button></div></div>`).join(''):'';
    const all=menuCategories||[];
    const term=String(document.getElementById('menuCategorySearch')?.value||'').trim().toLowerCase();
    const filtered=all.filter(category=>!term||String(category.name||'').toLowerCase().includes(term));
    if(grid)grid.innerHTML=all.length?(filtered.length?renderRows(filtered):'<div class="empty">No categories match your search.</div>'):'<div class="empty">No menu categories created yet.</div>';
    if(list)list.innerHTML=all.length?renderRows(all):'<div class="empty">No menu categories created yet.</div>';
}
function openMenuCategoryModal(category=null){
    document.getElementById('menuCategoryEditingId').value=category?.id||'';
    document.getElementById('menuCategoryName').value=category?.name||'';
    document.getElementById('menuCategorySort').value=category?.sort_order??0;
    document.getElementById('menuCategoryActive').value=category?.active===false?'false':'true';
    currentMenuCategoryImageData=category?.image_url||category?.imageUrl||null;pendingMenuCategoryImageBlob=null;menuCategoryImageWasCleared=false;releaseImagePreviewUrl(menuCategoryImagePreviewUrl);menuCategoryImagePreviewUrl=null;setImageUploadStatus('menuCategoryImageStatus','','');
    const file=document.getElementById('menuCategoryImageFile');if(file)file.value='';
    renderMenuCategoryImagePreview();
    document.getElementById('menuCategoryModalTitle').textContent=category?'Edit Menu Category':'Create Menu Category';
    document.getElementById('menuCategoryModal').style.display='flex';
    renderMenuCategoryMaster();
}
function closeMenuCategoryModal(){document.getElementById('menuCategoryModal')?.style.setProperty('display','none');}
function editMenuCategory(id){const c=menuCategories.find(x=>Number(x.id)===Number(id));if(c)openMenuCategoryModal(c);}
function renderMenuCategoryImagePreview(){const box=document.getElementById('menuCategoryImagePreview');if(!box)return;box.innerHTML=currentMenuCategoryImageData?`<img src="${esc(currentMenuCategoryImageData)}" alt="Category image preview" loading="lazy" decoding="async">`:'<span class="menu-category-image-placeholder">▦</span><span><strong>No category image</strong><small>Add an image to feature this category on the guest QR menu.</small></span>';box.classList.toggle('has-image',Boolean(currentMenuCategoryImageData));}
async function previewMenuCategoryImage(file){
    if(!file)return;
    try{
        const blob=await optimizeImageForStorage(file,800,200*1024,200*1024);
        releaseImagePreviewUrl(menuCategoryImagePreviewUrl);
        pendingMenuCategoryImageBlob=blob;menuCategoryImagePreviewUrl=URL.createObjectURL(blob);currentMenuCategoryImageData=menuCategoryImagePreviewUrl;menuCategoryImageWasCleared=false;
        setImageUploadStatus('menuCategoryImageStatus',`Optimized · ${(blob.size/1024).toFixed(0)} KB · ready to upload`,'ready');renderMenuCategoryImagePreview();
    }catch(error){const input=document.getElementById('menuCategoryImageFile');if(input)input.value='';setImageUploadStatus('menuCategoryImageStatus','', '');alert(error.message||'Unable to read this image.');}
}
function clearMenuCategoryImage(){releaseImagePreviewUrl(menuCategoryImagePreviewUrl);menuCategoryImagePreviewUrl=null;pendingMenuCategoryImageBlob=null;currentMenuCategoryImageData=null;menuCategoryImageWasCleared=true;const file=document.getElementById('menuCategoryImageFile');if(file)file.value='';setImageUploadStatus('menuCategoryImageStatus','Image will be removed when you save.','ready');renderMenuCategoryImagePreview();}

async function saveMenuCategory(){
    let id=document.getElementById('menuCategoryEditingId')?.value||'';
    const wasNew=!id;
    const payload={name:document.getElementById('menuCategoryName')?.value.trim(),sortOrder:Number(document.getElementById('menuCategorySort')?.value||0),active:document.getElementById('menuCategoryActive')?.value!=='false'};
    if(!payload.name)return alert('Enter a category name.');
    try{
        const saved=await api(id?`/menu/categories/${id}`:'/menu/categories',{method:id?'PUT':'POST',body:JSON.stringify(payload)});
        id=String(saved.id||id);
        if(id)document.getElementById('menuCategoryEditingId').value=id;
        if(pendingMenuCategoryImageBlob){
            setImageUploadStatus('menuCategoryImageStatus','Uploading image…','uploading');
            const uploaded=await uploadManagedImage('category',id,pendingMenuCategoryImageBlob,'menuCategoryImageStatus');
            releaseImagePreviewUrl(menuCategoryImagePreviewUrl);menuCategoryImagePreviewUrl=null;pendingMenuCategoryImageBlob=null;menuCategoryImageWasCleared=false;currentMenuCategoryImageData=uploaded.imageUrl;
            setImageUploadStatus('menuCategoryImageStatus',`Uploaded · ${(uploaded.size/1024).toFixed(0)} KB`,'success');
        }else if(menuCategoryImageWasCleared){
            setImageUploadStatus('menuCategoryImageStatus','Removing image…','uploading');
            await api(`/image-storage/category/${id}`,{method:'DELETE'});
            menuCategoryImageWasCleared=false;currentMenuCategoryImageData=null;setImageUploadStatus('menuCategoryImageStatus','Image removed.','success');
        }
        await loadMenuCategories();await loadMenu();
        if(wasNew){document.getElementById('menuCategoryName').value='';document.getElementById('menuCategoryEditingId').value='';currentMenuCategoryImageData=null;const file=document.getElementById('menuCategoryImageFile');if(file)file.value='';releaseImagePreviewUrl(menuCategoryImagePreviewUrl);menuCategoryImagePreviewUrl=null;pendingMenuCategoryImageBlob=null;menuCategoryImageWasCleared=false;setImageUploadStatus('menuCategoryImageStatus','','');renderMenuCategoryImagePreview();document.getElementById('menuCategoryModalTitle').textContent='Create Menu Category';const menuSelect=document.getElementById('menuCategory');if(menuSelect&&payload.active)menuSelect.value=payload.name;}
        else{currentMenuCategoryImageData=menuCategories.find(category=>String(category.id)===id)?.image_url||null;renderMenuCategoryImagePreview();}
        alert(wasNew?'Category created successfully.':'Category updated successfully.');
    }catch(error){setImageUploadStatus('menuCategoryImageStatus',error.message||'Could not save category image.','error');alert(error.message);}
}
async function toggleMenuCategory(id){const c=menuCategories.find(x=>Number(x.id)===Number(id));if(!c)return;try{await api(`/menu/categories/${id}`,{method:'PUT',body:JSON.stringify({name:c.name,sortOrder:c.sort_order,active:!c.active})});await loadMenuCategories();await loadMenu();}catch(e){alert(e.message);}}
async function deleteMenuCategory(id){if(!confirm('Delete this menu category?'))return;try{await api(`/menu/categories/${id}`,{method:'DELETE'});await loadMenuCategories();await loadMenu();}catch(e){alert(e.message);}}

function billingCategoryDisplayName(value){
    return String(value||"").trim().toLocaleLowerCase().replace(/(^|[\s-])([a-z])/g,(_,prefix,letter)=>`${prefix}${letter.toLocaleUpperCase()}`);
}
function billingCategoryHue(value){
    let hash=0;for(const character of String(value||""))hash=(hash*31+character.charCodeAt(0))%360;return hash;
}
function renderBillingAccountTabs() {
    const tabs = document.getElementById("billingAccountTabs");
    const select = document.getElementById("billingMenuAccountSelect");
    if (!tabs || !select) return;
    tabs.innerHTML = "";
    [...select.options].forEach(option => {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = option.value === "all" ? "All accounts" : option.textContent;
        button.className = option.value === selectedBillingMenuAccountId ? "active" : "";
        button.setAttribute("aria-pressed", String(option.value === selectedBillingMenuAccountId));
        button.onclick = () => selectBillingMenuAccount(option.value);
        tabs.appendChild(button);
    });
}
function toggleBillingOrderNotes() {
    const panel = document.querySelector("#new-order .billing-cart-panel");
    const input = document.getElementById("billingOrderNotes");
    if (!panel || !input) return;
    panel.classList.toggle("billing-notes-expanded");
    if (panel.classList.contains("billing-notes-expanded")) input.focus();
}
function billingMenuFoodMark(item) {
    const tags = (Array.isArray(item.tags) ? item.tags : []).map(tag => String(tag).toLowerCase().replace(/[\s_-]+/g, ""));
    const nature = String(item.nature || "").toLowerCase().replace(/[\s_-]+/g, "");
    const nonVeg = tags.some(tag => tag.includes("nonveg") || tag.includes("egg")) || nature.includes("nonveg");
    const veg = !nonVeg && (tags.some(tag => tag === "veg" || tag === "vegetarian") || nature === "veg" || nature === "vegetarian");
    return nonVeg || veg ? '<span class="billing-food-mark ' + (nonVeg ? 'non-veg' : 'veg') + '" aria-label="' + (nonVeg ? 'Non-vegetarian' : 'Vegetarian') + '"></span>' : "";
}

function renderBillingMenuAccountSelect(){
    appSettings.menuAccounts=normalizeMenuAccounts(appSettings.menuAccounts);
    const select=document.getElementById("billingMenuAccountSelect");
    if(!appSettings.menuAccounts.some(account=>account.id===selectedBillingMenuAccountId))selectedBillingMenuAccountId="all";
    if(!select)return;
    select.innerHTML='<option value="all">All accounts</option>'+appSettings.menuAccounts.map(account=>`<option value="${esc(account.id)}">${esc(account.name)}</option>`).join("");
    select.value=selectedBillingMenuAccountId;
    renderBillingAccountTabs();
}
function selectBillingMenuAccount(accountId){
    selectedBillingMenuAccountId=String(accountId||"all");
    loadMenu();
}
async function loadMenu() {
    try {
        await loadMenuCategories();
        currentMenu = await loadMenuItems();
        appSettings.menuAccounts=normalizeMenuAccounts(appSettings.menuAccounts);
        renderBillingMenuAccountSelect();
        const sidebar = document.getElementById("billingCategorySidebar");
        const grid = document.querySelector("#new-order .menu-grid");
        if (!grid) return;

        const selectedAccount=appSettings.menuAccounts.find(account=>account.id===selectedBillingMenuAccountId)||null;
        const mappedCategoryIds=new Set(selectedAccount?.categoryIds||[]);
        const activeCategories=menuCategories.filter(category=>category.active!==false&&category.name);
        const accountCategories=selectedAccount?activeCategories.filter(category=>mappedCategoryIds.has(String(category.id))):activeCategories;
        const accountCategoryNames=new Set(accountCategories.map(category=>String(category.name||"").trim().toLocaleLowerCase()));
        const availableChannelMenu=currentMenu.filter(item=>item.available!==false&&isMenuItemAvailableOnSaleChannel(item));
        const channelMenu=selectedAccount
            ? availableChannelMenu.filter(item=>accountCategoryNames.has(String(item.category||"Uncategorized").trim().toLocaleLowerCase()))
            : availableChannelMenu;
        const categories=[...new Set([
            ...accountCategories.map(category=>String(category.name||"").trim()).filter(Boolean),
            ...channelMenu.map(item=>String(item.category||"Uncategorized").trim()).filter(Boolean)
        ])];

        if (sidebar) {
    sidebar.innerHTML = "";
    categories.forEach(function (category, index) {
        const button = document.createElement("button");

        button.type = "button";
        button.className = `category-btn${index===0?" active":""}`;

        const displayCategory=billingCategoryDisplayName(category);
        const categoryHue=billingCategoryHue(category);
        button.setAttribute("aria-label",displayCategory);
        button.innerHTML =
            `<span class="billing-category-initial" style="--category-hue:${categoryHue}" aria-hidden="true">${esc(displayCategory.charAt(0).toLocaleUpperCase()||"•")}</span><span class="billing-category-name">${esc(displayCategory)}</span>`;

        button.addEventListener("click", function () {
            filterCategory(category, button);
        });

        sidebar.appendChild(button);
    });
}

        grid.innerHTML = "";
        if (!channelMenu.length) {
            grid.innerHTML = selectedAccount&&!accountCategories.length
                ? `<div class="menu-empty-state">No active categories are mapped to ${esc(selectedAccount.name)}. Update its category mapping in Menu → Menu Accounts.</div>`
                : `<div class="menu-empty-state">No items are available on the ${esc(getSaleChannel(currentSaleChannelKey())?.label || "selected")} channel${selectedAccount?` for ${esc(selectedAccount.name)}`:""}. Update item channel availability in Menu Management.</div>`;
            return;
        }
        channelMenu.forEach(item => {
            const card = document.createElement("div");
            card.className = "food-card modern-food-card";
            card.tabIndex = 0;
            card.setAttribute("role", "button");
            card.setAttribute("aria-label", String(item.name || "Menu item"));
            card.dataset.category = String(item.category || "Uncategorized").trim();
            const variants = getAvailableMenuVariants(item);
            const hasVariants = Array.isArray(item.variants) && item.variants.length > 0;
            const variantsUnavailable = hasVariants && variants.length === 0;
            card.classList.toggle("variants-unavailable", variantsUnavailable);
            card.setAttribute("aria-disabled", variantsUnavailable ? "true" : "false");
            card.onclick = () => {
                if (!variantsUnavailable) selectBillingMenuItem(item);
            };

            card.onkeydown = event => { if (event.target === card && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); if (!variantsUnavailable) selectBillingMenuItem(item); } };
            const image = item.image_url || item.imageUrl || "";
            const startingPrice = variants.length
                ? Math.min(...variants.map(variant => resolveMenuPrice(item, variant)))
                : resolveMenuPrice(item);
            card.innerHTML = `
                <div class="food-card-image">
                    ${image
                        ? `<img src="${esc(image)}" alt="${esc(item.name)}" loading="lazy" decoding="async">`
                        : `<div class="food-icon">${billingCutleryIcon()}</div>`}
                    ${hasVariants ? `<span class="variant-badge">${variantsUnavailable ? "Unavailable" : `${variants.length} size${variants.length > 1 ? "s" : ""}`}</span>` : ""}
                </div>
                ${billingMenuFoodMark(item)}
                <div class="food-card-content">
                    <h3>${esc(item.name)}</h3>
                    <p class="food-meta">${esc(item.category || "Uncategorized")} · ${esc(item.unit || "ea")}</p>
                    <div class="food-card-bottom"><strong>${variants.length ? `From ${money(startingPrice)}` : variantsUnavailable ? "Unavailable" : money(startingPrice)}</strong><button type="button" ${variantsUnavailable ? "disabled" : ""}>${hasVariants ? "Choose" : "Add"}</button></div>
                </div>`;
            const addBtn = card.querySelector("button");
            if (addBtn) addBtn.onclick = e => {
                e.stopPropagation();
                if (!variantsUnavailable) selectBillingMenuItem(item);
            };
            grid.appendChild(card);
        });
        const initialCategory=categories.find(category=>channelMenu.some(item=>String(item.category||"Uncategorized").trim().toLowerCase()===String(category).trim().toLowerCase()))||categories[0]||"All";
        const initialButton=sidebar?.querySelector(`.category-btn:nth-child(${Math.max(1,categories.indexOf(initialCategory)+1)})`);
        filterCategory(initialCategory,initialButton||null);
    } catch (e) {
        console.error("Load menu failed:", e);
    }
}

function menuIcon() { return ""; }

function setBillingMenuView(view){
    const mode=["grid","list","tile"].includes(String(view))?String(view):"grid";
    const grid=document.getElementById("billingMenuGrid");
    if(!grid)return;
    grid.dataset.view=mode;
    document.querySelectorAll("[data-billing-menu-view]").forEach(button=>{
        const active=button.dataset.billingMenuView===mode;
        button.classList.toggle("is-active",active);
        button.setAttribute("aria-pressed",active?"true":"false");
    });
}

function filterCategory(category, button) {
    const selectedCategory = String(category || "")
        .trim()
        .toLowerCase();

    document
        .querySelectorAll("#billingCategorySidebar .category-btn")
        .forEach(function (btn) {
            btn.classList.remove("active");
        });

    if (button) {
        button.classList.add("active");
    }

    document
        .querySelectorAll("#new-order .food-card")
        .forEach(function (card) {
            const cardCategory = String(
                card.dataset.category || ""
            )
                .trim()
                .toLowerCase();

            card.style.display =
                selectedCategory === "all" ||
                cardCategory === selectedCategory
                    ? ""
                    : "none";
        });
}
// ==========================================
// PAYMENT
// ==========================================

let paymentCategory = "full";
let selectedPaymentMethod = "";
let paymentCollectedSoFar = 0;
let paymentDueNow = 0;
let splitPayments = [];
let previousPaymentAllocations = [];

function getCurrentCheckoutBreakdown() {
    const calculated = getBillingBreakdown();
    const order = currentOpenOrderData?.order;
    const isCompletedOrder = String(order?.status || "").trim().toLowerCase() === "completed";
    if (!currentOpenOrderId || (!isQrTrackedOrder(order) && !isCompletedOrder)) return calculated;
    return {
        ...calculated,
        subtotal: Number(order.subtotal || 0),
        discount: Number(order.discount || 0),
        serviceCharge: Number(order.service_charge || 0),
        gst: Number(order.gst || 0),
        total: Number(order.total || 0),
        roundingAdjustment: 0
    };
}

async function openPayment() {
    const newOrderPage = document.getElementById("new-order");
    if (!newOrderPage?.classList.contains("active-page")) return;
    if (!hasFeaturePermission("record_payment_and_settle_order")) return alert("You do not have permission to record payments or settle orders. Ask your manager for access.");
    if (!cart.length) return alert("Please add at least one item.");
    if (orderType === "Dine-in" && !document.getElementById("tableNumber")?.value) return alert("Please select a table for Dine-in.");

    paymentCollectedSoFar = 0;
    previousPaymentAllocations = [];
    if (currentOpenOrderId) {
        try {
            const summary = await api(`/orders/${currentOpenOrderId}/payment-summary`);
            paymentCollectedSoFar = Math.max(0, Number(summary.amountCollected || 0));
            previousPaymentAllocations = Array.isArray(summary.allocations) ? summary.allocations : [];
            if (currentOpenOrderData) currentOpenOrderData.paymentSummary = summary;
        } catch (error) {
            return alert("Unable to load previous payments: " + error.message);
        }
    }
    if (!newOrderPage.classList.contains("active-page") || !cart.length) return;

    const breakdown = getCurrentCheckoutBreakdown();
    if (!validateBillingDiscountReason(breakdown)) return;
    paymentDueNow = Math.max(0, Number(breakdown.total || 0) - paymentCollectedSoFar);
    paymentCategory = "full";
    selectedPaymentMethod = preferredPaymentMethod();
    renderPaymentMethods();
    splitPayments = [];
    document.querySelectorAll('input[name="paymentCategory"]').forEach(input => input.checked = input.value === "full");
    const received = document.getElementById("cashReceived");
    if (received) received.value = paymentDueNow.toFixed(2);
    const splitAmount = document.getElementById("splitPaymentAmount");
    if (splitAmount) splitAmount.value = "";
    const date = document.getElementById("paymentOrderDate");
    if (date) date.textContent = formatPOSDateTime();
    const type = document.getElementById("paymentOrderType");
    if (type) type.textContent = orderType + (document.getElementById("tableNumber")?.value ? " · " + document.getElementById("tableNumber").value : "");
    document.getElementById("paymentCurrencySymbol") && (document.getElementById("paymentCurrencySymbol").textContent = appSettings.currency || "₹");
    document.querySelectorAll("[data-payment-method]").forEach(button => {
        button.classList.toggle("selected", button.dataset.paymentMethod === selectedPaymentMethod);
        button.setAttribute("aria-pressed", button.dataset.paymentMethod === selectedPaymentMethod ? "true" : "false");
    });
    setPaymentCategory("full");
    const modal = document.getElementById("paymentModal");
    if (modal) modal.style.display = "flex";
}

function closePayment() {
    const modal = document.getElementById("paymentModal");
    if (modal) modal.style.display = "none";
}

function renderNonChargeableReasonOptions() {
    const select = document.getElementById("paymentNonChargeableReason");
    if (!select) return;
    const selected = select.value;
    const reasons = normalizeNonChargeableReasons(appSettings.nonChargeableReasons || DEFAULT_NON_CHARGEABLE_REASONS);
    select.innerHTML = '<option value="">Choose a reason</option>' + reasons.map(reason => `<option value="${esc(reason)}">${esc(reason)}</option>`).join("");
    if (reasons.includes(selected)) select.value = selected;
    const hint = document.getElementById("nonChargeableReasonHint");
    if (hint) hint.textContent = reasons.length ? "Choose the reason for this no-charge bill." : "Add reasons in Settings before completing a non-chargeable bill.";
    select.disabled = reasons.length === 0;
}

function setPaymentCategory(category) {
    const previousCategory = paymentCategory;
    paymentCategory = ["full", "partial", "split", "non-chargeable"].includes(category) ? category : "full";
    const nonChargeable = paymentCategory === "non-chargeable";
    const single = document.getElementById("singlePaymentEntry");
    const split = document.getElementById("splitPaymentEntry");
    const notice = document.getElementById("nonChargeableNotice");
    const methods = document.querySelector(".pos-payment-method-section");
    renderNonChargeableReasonOptions();
    if (single) single.hidden = nonChargeable || paymentCategory === "split";
    if (split) split.hidden = nonChargeable || paymentCategory !== "split";
    if (notice) notice.hidden = !nonChargeable;
    if (methods) methods.hidden = nonChargeable;
    const label = document.getElementById("paymentReceivedLabel");
    if (label) label.textContent = paymentCategory === "partial" ? "Amount to collect" : isCashPaymentMethod(selectedPaymentMethod) ? "Cash received" : "Payment amount";
    const hint = document.getElementById("paymentMethodHint");
    if (hint) hint.textContent = paymentCategory === "split" ? "Choose a method for each amount" : "Choose one method";
    const received = document.getElementById("cashReceived");
    if (received && paymentCategory === "full") received.value = paymentDueNow.toFixed(2);
    if (received && paymentCategory === "partial" && previousCategory !== "partial") received.value = "";
    if (paymentCategory !== "split") {
        splitPayments = [];
        renderSplitPayments();
    }
    updatePaymentSummary();
}

function selectPaymentMethod(method) {
    selectedPaymentMethod = String(method || preferredPaymentMethod());
    document.querySelectorAll("[data-payment-method]").forEach(button => {
        const selected = button.dataset.paymentMethod === selectedPaymentMethod;
        button.classList.toggle("selected", selected);
        button.setAttribute("aria-pressed", selected ? "true" : "false");
    });
    const label = document.getElementById("paymentReceivedLabel");
    if (label && paymentCategory !== "split") label.textContent = paymentCategory === "partial" ? "Amount to collect" : isCashPaymentMethod(selectedPaymentMethod) ? "Cash received" : "Payment amount";
    const received = document.getElementById("cashReceived");
    if (received && paymentCategory === "full" && !isCashPaymentMethod(selectedPaymentMethod)) received.value = paymentDueNow.toFixed(2);
    updatePaymentSummary();
}

function addSplitPayment() {
    const amount = Number(document.getElementById("splitPaymentAmount")?.value || 0);
    if (!Number.isFinite(amount) || amount <= 0) return alert("Enter a payment amount greater than zero.");
    splitPayments.push({ method: selectedPaymentMethod, amount: Math.round(amount * 100) / 100 });
    const input = document.getElementById("splitPaymentAmount");
    if (input) input.value = "";
    renderSplitPayments();
    updatePaymentSummary();
}
function removeSplitPayment(index) {
    splitPayments.splice(index, 1);
    renderSplitPayments();
    updatePaymentSummary();
}
function renderSplitPayments() {
    const list = document.getElementById("splitPaymentList");
    if (!list) return;
    list.innerHTML = splitPayments.map((payment, index) => `<div class="split-payment-row"><span>${esc(payment.method)}</span><strong>${money(payment.amount)}</strong><button type="button" aria-label="Remove payment" onclick="removeSplitPayment(${index})">×</button></div>`).join("");
}
function updatePaymentSummary() {
    const b = getCurrentCheckoutBreakdown();
    const setMoney = (id, value) => { const element = document.getElementById(id); if (element) element.textContent = money(value); };
    setMoney("paymentSubtotal", b.subtotal);
    setMoney("paymentCharges", b.serviceCharge);
    setMoney("paymentTax", b.gst);
    renderLiveTaxBreakdown("paymentTaxBreakdown", b.taxBreakdown);
    setMoney("paymentDiscount", b.discount);
    const roundingRow = document.getElementById("paymentRoundingRow");
    if (roundingRow) roundingRow.hidden = Math.abs(Number(b.roundingAdjustment || 0)) < 0.005;
    setMoney("paymentRounding", b.roundingAdjustment || 0);
    setMoney("paymentBillTotal", b.total);
    setMoney("paymentBillTotalHeader", b.total);
    const due = Math.max(0, Number(b.total || 0) - paymentCollectedSoFar);
    let currentCollection = 0;
    if (paymentCategory === "partial") currentCollection = Math.min(due, Math.max(0, Number(document.getElementById("cashReceived")?.value || 0)));
    if (paymentCategory === "split") currentCollection = Math.min(due, splitPayments.reduce((sum, payment) => sum + payment.amount, 0));
    if (paymentCategory === "full") currentCollection = due;
    if (paymentCategory === "non-chargeable") currentCollection = 0;
    const amountCollected = paymentCollectedSoFar + currentCollection;
    const amountDue = paymentCategory === "non-chargeable" ? 0 : Math.max(0, due - currentCollection);
    setMoney("paymentAmountCollected", amountCollected);
    setMoney("paymentAmountDue", amountDue);
    setMoney("checkoutAmountCollected", amountCollected);
    setMoney("checkoutAmountDue", amountDue);
    const entered = Number(document.getElementById("cashReceived")?.value || 0);
    const applied = paymentCategory === "partial" ? entered : due;
    setMoney("changeAmount", isCashPaymentMethod(selectedPaymentMethod) && paymentCategory !== "split" ? Math.max(0, entered - applied) : 0);
    const allocations = document.getElementById("paymentAllocations");
    if (allocations) allocations.innerHTML = [
        ...previousPaymentAllocations.map(payment => `<div><span>Paid · ${esc(payment.method)}</span><strong>${money(payment.amount)}</strong></div>`),
        ...splitPayments.map(payment => `<div><span>This payment · ${esc(payment.method)}</span><strong>${money(payment.amount)}</strong></div>`)
    ].join("");
}
function updateCashChange() { updatePaymentSummary(); }
function choosePayment(method) { selectPaymentMethod(method); }

async function confirmPOSPayment() {
    const due = Math.max(0, Number(getCurrentCheckoutBreakdown().total || 0) - paymentCollectedSoFar);
    if (paymentCategory === "non-chargeable") {
        const nonChargeableReason = document.getElementById("paymentNonChargeableReason")?.value || "";
        if (!nonChargeableReason) return alert("Choose a non-chargeable reason before continuing.");
        return completeOrder("Non-chargeable", { paymentMode: "non-chargeable", nonChargeable: true, nonChargeableReason, amountDue: due, keepOpen: false });
    }
    if (paymentCategory === "partial") {
        const amount = Math.round(Number(document.getElementById("cashReceived")?.value || 0) * 100) / 100;
        if (!Number.isFinite(amount) || amount <= 0 || amount >= due) return alert("Enter an amount greater than zero and less than the remaining balance. Use Full Payment to settle the full balance.");
        if (isCashPaymentMethod(selectedPaymentMethod) && Number(document.getElementById("cashReceived")?.value || 0) < amount) return alert("Cash received is less than the payment amount.");
        return completeOrder(selectedPaymentMethod, { paymentMode: "partial", payments: [{ method: selectedPaymentMethod, amount }], amountDue: due, keepOpen: false });
    }
    if (paymentCategory === "split") {
        const amount = Math.round(splitPayments.reduce((sum, payment) => sum + payment.amount, 0) * 100) / 100;
        if (splitPayments.length < 2) return alert("Add at least two payment methods for a split payment.");
        if (Math.abs(amount - due) > 0.01) return alert("Split payments must add up to the remaining balance of " + money(due) + ".");
        return completeOrder(splitPayments.map(payment => payment.method).join(" + "), { paymentMode: "split", payments: splitPayments.slice(), amountDue: due, keepOpen: false });
    }
    const tendered = Number(document.getElementById("cashReceived")?.value || 0);
    if (isCashPaymentMethod(selectedPaymentMethod) && tendered < due) return alert("Cash received is less than the remaining bill amount.");
    return completeOrder(selectedPaymentMethod, { paymentMode: "full", payments: [{ method: selectedPaymentMethod, amount: due }], amountDue: due, keepOpen: false });
}

let completingOrder = false;
let clearNewOrderDraftAfterPayment = false;

function safeBillingCustomerId(value) {
    if (value === null || value === undefined || value === "") return null;
    const customerId = Number(value);
    return Number.isSafeInteger(customerId) && customerId > 0 ? customerId : null;
}

async function completeOrder(paymentMethod, paymentOptions = {}) {
    if (completingOrder) return;
    if (!hasFeaturePermission("record_payment_and_settle_order")) return alert("You do not have permission to record payments or settle orders. Ask your manager for access.");
    if (!cart.length) return alert("There are no items in the order.");
    const priorOrder = currentOpenOrderData?.order || {};
    const isCompletedDueCollection = Boolean(
        currentOpenOrderId &&
        String(priorOrder.status || "").toLowerCase() === "completed" &&
        Number(currentOpenOrderData?.paymentSummary?.amountDue || 0) > 0
    );
    if (!isCompletedDueCollection && !validateBillingCustomerInfo()) return;
    const isQrExistingOrder = Boolean(currentOpenOrderId && isQrTrackedOrder(priorOrder));
    const orderSaleChannelKey = priorOrder.sales_channel_key || currentSaleChannelKey();
    const orderKotPrintMode = getKOTPrintModeForChannel(orderSaleChannelKey);
    const invalidOpenItem = cart.find(item => item.isOpenItem && (!String(item.name || "").trim() || !Number.isFinite(Number(item.price)) || Number(item.price) < 0));
    if (invalidOpenItem) return alert("Enter a valid name and price for each open item.");
    if(canKitchenReceiveKOTAlerts())primeKOTAlertAudio();
    const b = getCurrentCheckoutBreakdown();
    if (!validateBillingDiscountReason(b)) return;
    const subtotal = b.subtotal;
    const gst = b.gst;
    const total = b.total;
    const paymentsToRecord = Array.isArray(paymentOptions.payments) ? paymentOptions.payments : [{ method: paymentMethod, amount: total }];

    completingOrder = true;
    try {
        const tableNumber = document.getElementById("tableNumber")?.value || null;
        const customerName = document.getElementById("billingCustomerNameQuick")?.value.trim() || "";
        const customerPhone = document.getElementById("billingCustomerPhoneQuick")?.value.trim() || "";
        const customerEmail = document.getElementById("billingCustomerEmailQuick")?.value.trim() || "";
        const customerDetails = getBillingCustomerDetails();
        if (Object.values(customerDetails).some(Boolean)) {
            if (!customerName || !customerPhone) throw new Error("Please enter both customer name and phone number, or leave customer details blank.");
        }
        let billingCustomer = null;
        if (customerName && customerPhone && !isQrExistingOrder && !isCompletedDueCollection) {
            const customerResult = await api("/customers/save-for-billing", { method: "POST", body: JSON.stringify(customerDetails) });
            billingCustomer = customerResult.customer || null;
            cacheBillingCustomer(billingCustomer);
        }
        const checkoutCustomerId = safeBillingCustomerId(billingCustomer?.id ?? (currentOpenOrderId ? priorOrder.customer_id : null));
        const orderPayload = {
            orderType, saleChannelKey: orderSaleChannelKey, tableNumber, pax: orderType === "Dine-in" ? getCurrentBillingPax() : null, subtotal, gst, total, paymentMethod,
            customerId: checkoutCustomerId,
            discount: b.orderDiscount, serviceCharge: b.serviceCharge,
            discountOverride: b.discountOverride, chargeOverride: b.chargeOverride,
            discountAdjustmentId: b.discountId, chargeAdjustmentId: b.chargeId,
            discountReason: b.discount > 0 ? b.discountReason || null : null,
            discountAdjustmentName: b.discount > 0 ? b.discountReason || b.discountName || null : null,
            chargeAdjustmentName: b.serviceCharge > 0 ? b.chargeName || null : null,
            marketingDealId: b.marketingDealId, marketingDealName: b.marketingDealName,
            notes: document.getElementById("billingOrderNotes")?.value.trim() || null,
            items: cart.map(item => ({ menuId: item.id, variantId: item.variantId || null, name: item.name, price: item.price, basePrice: item.basePrice ?? item.price, options: item.options || [], quantity: item.quantity, unit: item.unit, taxRate: item.taxRate, taxMode: item.taxMode, itemDiscountRuleId: item.itemDiscountRuleId || null })),
            itemCancellationReasons: cartItemCancellationReasons.slice()
        };
        let order;
        let orderNumber;
        const isNewOrder = !currentOpenOrderId;
        const billItems = cart.map(item => ({ name: item.name, price: Number(item.price), quantity: Number(item.quantity), unit: item.unit || "ea", options: item.options || [], itemDiscountAmount: getCartItemDiscountAmount(item), itemDiscountName: getSelectedBillingAdjustment(item.itemDiscountRuleId)?.name || "", taxRate: Number(item.taxRate ?? appSettings.gstRate ?? 0), taxMode: item.taxMode || "exclusive" }));
        const kotEnabled = appSettings.kotEnabled !== false;
        const checkoutPayload = {
            payments: paymentsToRecord,
            paymentMode: paymentOptions.paymentMode || (paymentOptions.nonChargeable ? "non-chargeable" : paymentOptions.keepOpen ? "partial" : "full"),
            paymentMethod,
            keepOpen: Boolean(paymentOptions.keepOpen),
            nonChargeable: Boolean(paymentOptions.nonChargeable),
            nonChargeableReason: String(paymentOptions.nonChargeableReason || ""),
            createKot: !isNewOrder && !isCompletedDueCollection && kotEnabled && !isQrExistingOrder && orderKotPrintMode === "checkout",
            customerId: checkoutCustomerId
        };
        let settlement;
        if (currentOpenOrderId) {
            const existing = currentOpenOrderData || await api(`/orders/${currentOpenOrderId}`);
            const orderId = existing.order?.id || currentOpenOrderId;
            const updated = isCompletedDueCollection
                ? await api(`/orders/${orderId}/settle`, { method: "POST", body: JSON.stringify(checkoutPayload) })
                : await api(`/orders/${orderId}`, { method: "PUT", body: JSON.stringify({ ...orderPayload, checkout: checkoutPayload }) });
            order = updated.order;
            orderNumber = order.order_number;
            settlement = updated;
        } else {
            orderNumber = (appSettings.orderPrefix || "ORD-") + Date.now().toString().slice(-8);
            const initialStatus = paymentOptions.keepOpen ? "Open" : "Pending";
            const result = await api("/orders", { method: "POST", body: JSON.stringify({ orderNumber, ...orderPayload, initialStatus, createKot: !paymentOptions.keepOpen && kotEnabled, checkout: checkoutPayload }) });
            order = result.order;
            currentOpenOrderId = order.id;
            currentOpenOrderData = { order, items: [] };
            settlement = result;
        }

        const completedOrder = settlement.order || order;
        const kotWasCreated=(isNewOrder&&!paymentOptions.keepOpen&&kotEnabled)||Boolean(checkoutPayload.createKot);
        if(kotWasCreated&&canKitchenReceiveKOTAlerts()){playKOTAlertSound();showKOTArrivalToast(1);}
        const invoice = settlement.invoice || null;
        const paymentSummary = settlement.paymentSummary || {};
        const settlementTotal = Number(completedOrder.total ?? total);
        const savedAllocations = Array.isArray(paymentSummary.allocations) ? paymentSummary.allocations : [];
        const fallbackAllocationTotals = new Map();
        if (!paymentOptions.nonChargeable) {
            [...(Array.isArray(previousPaymentAllocations) ? previousPaymentAllocations : []), ...paymentsToRecord].forEach(entry => {
                const method = String(entry?.method || paymentMethod || "Payment");
                const amount = Math.max(0, Number(entry?.amount || 0));
                if (amount > 0) fallbackAllocationTotals.set(method, (fallbackAllocationTotals.get(method) || 0) + amount);
            });
        }
        const fallbackAllocations = [...fallbackAllocationTotals.entries()].map(([method, amount]) => ({ method, amount }));
        const settlementAllocations = savedAllocations.length ? savedAllocations : fallbackAllocations;
        const allocationsCollected = settlementAllocations.reduce((sum, entry) => sum + Number(entry?.amount || 0), 0);
        const settlementCollected = settlementAllocations.length ? allocationsCollected
            : paymentSummary.amountCollected !== undefined ? Number(paymentSummary.amountCollected || 0)
            : Math.max(0, settlementTotal - Number(paymentSummary.amountDue || 0));
        const settlementDue = paymentOptions.nonChargeable || /non.?chargeable/i.test(String(paymentMethod || "")) ? 0
            : settlementAllocations.length || paymentSummary.amountCollected !== undefined
                ? Math.max(0, Math.round((settlementTotal - settlementCollected) * 100) / 100)
                : Number(paymentSummary.amountDue || 0);
        closePayment();
        cart = [];
        cartItemCancellationReasons = [];
        currentOpenOrderId = null;
        currentOpenOrderData = null;
        resetBillingOverrideFields();
        const tableInput = document.getElementById("tableNumber");
        if (tableInput) tableInput.value = "";
        updateCart();
        if (kotEnabled && orderKotPrintMode === "checkout" && !paymentOptions.keepOpen && !isQrExistingOrder) {
            Promise.resolve().then(() => printKOT(order.id,undefined,undefined,{auto:true})).catch(error => console.warn("Kitchen ticket print failed:", error));
        }
        window.currentBillData = {
            orderId: completedOrder.id || order.id,
            billingSettingsSnapshot: {
                ...billingSettingsSnapshotForChannel(completedOrder.sale_channel_key || order.sale_channel_key || selectedPOSChannelKey),
                ...(completedOrder.billing_settings_snapshot || order.billing_settings_snapshot || {})
            },
            isOpenOrder: Boolean(paymentOptions.keepOpen),
            orderNumber: completedOrder.order_number || orderNumber,
            invoiceNumber: invoice?.invoice_number || null,
            orderType: completedOrder.order_type || orderType,
            tableNumber: completedOrder.table_number || tableNumber,
            pax: completedOrder.pax || (orderType === "Dine-in" ? getCurrentBillingPax() : null),
            subtotal: Number(completedOrder.subtotal ?? subtotal),
            discount: Number(completedOrder.discount ?? b.discount),
            discountName: b.discountName,
            serviceCharge: Number(completedOrder.service_charge ?? b.serviceCharge),
            chargeName: b.chargeName,
            gst: Number(completedOrder.gst ?? gst),
            taxBreakdown: b.taxBreakdown,
            total: Number(completedOrder.total ?? total),
            roundingAdjustment: b.roundingAdjustment,
            paymentMethod,
            customerId: completedOrder.customer_id || billingCustomer?.id || null,
            customerName: completedOrder.customer_name || billingCustomer?.name || customerName || priorOrder.customer_name || null,
            customerCode: billingCustomer?.customer_code || billingCustomer?.code || null,
            customerPhone: completedOrder.customer_phone || billingCustomer?.phone || customerPhone || priorOrder.customer_phone || null,
            customerEmail: completedOrder.customer_email || billingCustomer?.email || customerEmail || priorOrder.customer_email || null,
            customerGstin: completedOrder.customer_gstin || billingCustomer?.gstin || customerDetails.gstin || null,
            customerBirthDate: completedOrder.customer_birth_date || billingCustomer?.birth_date || customerDetails.birthDate || null,
            customerAddress: completedOrder.customer_address || billingCustomer?.address || customerDetails.address || null,
            customerCity: completedOrder.customer_city || billingCustomer?.city || customerDetails.city || null,
            customerState: completedOrder.customer_state || billingCustomer?.state || customerDetails.state || null,
            paymentAllocations: settlementAllocations,
            cashierName: currentUser?.display_name || currentUser?.username || "",
            amountCollected: settlementCollected,
            amountDue: settlementDue,
            items: billItems
        };
        showPage("new-order");
        showProfileToast(paymentOptions.keepOpen ? "Payment recorded · balance due" : paymentOptions.paymentMode === "partial" ? "Order closed · balance due" : "Sale completed");
        const channelBillCopies = Number(window.currentBillData.billingSettingsSnapshot?.billCopies || 0);
        if (!paymentOptions.keepOpen && channelBillCopies > 0) Promise.resolve().then(() => window.printThermalBill({ auto: true })).catch(error => console.warn("Bill print failed:", error));
        if (hasPermission("dashboard")) updateDashboard().catch(error=>console.warn("Dashboard refresh failed:",error.message));
    } catch (error) {
        console.error(error);
        alert("Failed to complete payment: " + error.message);
    } finally {
        completingOrder = false;
        if (clearNewOrderDraftAfterPayment) {
            clearNewOrderDraftAfterPayment = false;
            clearNewOrderDraft();
        }
    }
}
async function saveOpenOrder(options = {}) {
    const manualKotPrint = options?.manualKotPrint === true;
    if (!cart.length) return alert("Please add at least one item to save the order.");
    const invalidOpenItem = cart.find(item => item.isOpenItem && (!String(item.name || "").trim() || !Number.isFinite(Number(item.price)) || Number(item.price) < 0));
    if (invalidOpenItem) return alert("Enter a valid name and price for each open item.");
    if (orderType === "Dine-in" && !document.getElementById("tableNumber")?.value) {
        return alert("Please select a table for Dine-in.");
    }
    if (!validateBillingCustomerInfo()) return;

    const openOrderId = currentOpenOrderId;
    const openOrderData = currentOpenOrderData;
    if (openOrderId && !(await ensureSavedItemCancellationReasons(openOrderData))) return { success: false };
    const orderTypeToSave = orderType;
    const orderNotes = document.getElementById("billingOrderNotes")?.value.trim() || "";
    const orderSaleChannelKey = openOrderData?.order?.sales_channel_key || currentSaleChannelKey();
    const orderKotPrintMode = getKOTPrintModeForChannel(orderSaleChannelKey);
    const openOrderStatus=String(openOrderData?.order?.status||"").toLowerCase();
    const isAcceptedQrOrder=Boolean(openOrderId&&isQrTrackedOrder(openOrderData?.order)&&["preparing","ready"].includes(openOrderStatus));
    const hasAddedOrderItems=cart.some(item=>Number(item.quantity||0)>Number(item.savedQuantity||0));
    const createKotForSave=appSettings.kotEnabled!==false&&hasAddedOrderItems;
    const autoPrintKotForSave=orderKotPrintMode==="save"||isAcceptedQrOrder;
    if(createKotForSave&&canKitchenReceiveKOTAlerts())primeKOTAlertAudio();

    const subtotal = calculateSubtotal();
    const b = getBillingBreakdown();
    if (!validateBillingDiscountReason(b)) return { success: false };
    const tableNumber = document.getElementById("tableNumber")?.value || null;
    const items = cart.map(item => ({
        menuId: item.id,
        variantId: item.variantId || null,
        name: item.name,
        price: item.price,
        basePrice: item.basePrice ?? item.price,
        options: item.options || [],
        quantity: item.quantity,
        unit: item.unit,
        taxRate: item.taxRate,
        taxMode: item.taxMode,
        itemDiscountRuleId: item.itemDiscountRuleId || null
    }));
    const customerName = document.getElementById("billingCustomerNameQuick")?.value.trim() || "";
    const customerPhone = document.getElementById("billingCustomerPhoneQuick")?.value.trim() || "";
    const customerEmail = document.getElementById("billingCustomerEmailQuick")?.value.trim() || "";
    const customerDetails = getBillingCustomerDetails();

    if (Object.values(customerDetails).some(Boolean)) {
        if (!customerName || !customerPhone) return alert("Please enter both customer name and phone number, or leave customer details blank.");
    }

    try {
        let billingCustomer = null;
        if (customerName && customerPhone) {
            const r = await api("/customers/save-for-billing", {
                method: "POST",
                body: JSON.stringify(customerDetails)
            });
            billingCustomer = r.customer || null;
            cacheBillingCustomer(billingCustomer);
        }

        if (openOrderId) {
            const result = await api(`/orders/${openOrderId}`, {
                method: "PUT",
                body: JSON.stringify({
                    orderType: orderTypeToSave, saleChannelKey: orderSaleChannelKey, tableNumber, pax: orderTypeToSave === "Dine-in" ? getCurrentBillingPax() : null, subtotal, gst: b.gst, total: b.total,
                    paymentMethod: openOrderData?.order?.payment_method || null,
                    customerId: safeBillingCustomerId(billingCustomer?.id ?? (openOrderId ? openOrderData?.order?.customer_id : null)),
                    discount: b.orderDiscount,
                    serviceCharge: b.serviceCharge,
                    discountOverride: b.discountOverride,
                    chargeOverride: b.chargeOverride,
                    discountAdjustmentId: b.discountId,
                    chargeAdjustmentId: b.chargeId,
                    discountReason: b.discount > 0 ? b.discountReason || null : null,
                    discountAdjustmentName: b.discount > 0 ? b.discountReason || b.discountName || null : null,
                    chargeAdjustmentName: b.serviceCharge > 0 ? b.chargeName || null : null,
                    marketingDealId: b.marketingDealId,
                    marketingDealName: b.marketingDealName,
                    notes: orderNotes || null,
                    createKot: createKotForSave,
                    items,
                    itemCancellationReasons: cartItemCancellationReasons.slice()
                })
            });
            if(createKotForSave&&canKitchenReceiveKOTAlerts()){playKOTAlertSound();showKOTArrivalToast(1);}
            cart = [];
            cartItemCancellationReasons = [];
            currentOpenOrderId = null;
            currentOpenOrderData = null;
            resetBillingOverrideFields();
            updateCart();
            const savedStatus = String(result.order.status || "").toLowerCase();
            showProfileToast(savedStatus === "completed" ? "Bill changes saved successfully." : "Order saved successfully.");
            const refreshes=[loadTables(),updateOrdersTable()];
            if(hasPermission("dashboard","view"))refreshes.push(updateDashboard());
            await Promise.allSettled(refreshes);
            if (manualKotPrint) await printBillingKOTForOrder(result.order.id);
            else if (createKotForSave && autoPrintKotForSave) Promise.resolve().then(() => printKOT(result.order.id,undefined,undefined,{auto:true})).catch(error => console.warn("Kitchen ticket print failed:", error));
            return { success: true, orderId: Number(result.order.id) };
        }

        const orderNumber = (appSettings.orderPrefix || "ORD-") + Date.now().toString().slice(-8);
        const result = await api("/orders", {
            method: "POST",
            body: JSON.stringify({
                orderNumber, orderType: orderTypeToSave, saleChannelKey: orderSaleChannelKey, tableNumber, pax: orderTypeToSave === "Dine-in" ? getCurrentBillingPax() : null, subtotal,
                gst: b.gst, total: b.total, paymentMethod: null,
                customerId: safeBillingCustomerId(billingCustomer?.id),
                discount: b.orderDiscount, serviceCharge: b.serviceCharge,
                discountOverride: b.discountOverride, chargeOverride: b.chargeOverride,
                discountAdjustmentId: b.discountId, chargeAdjustmentId: b.chargeId,
                discountReason: b.discount > 0 ? b.discountReason || null : null,
                discountAdjustmentName: b.discount > 0 ? b.discountReason || b.discountName || null : null,
                chargeAdjustmentName: b.serviceCharge > 0 ? b.chargeName || null : null,
                marketingDealId: b.marketingDealId,
                marketingDealName: b.marketingDealName,
                notes: orderNotes || null,
                initialStatus: "Open", createKot: appSettings.kotEnabled !== false && orderKotPrintMode === "save", items
            })
        });
        if(appSettings.kotEnabled!==false&&orderKotPrintMode==="save"&&canKitchenReceiveKOTAlerts()){playKOTAlertSound();showKOTArrivalToast(1);}

        cart = [];
        currentOpenOrderId = null;
        currentOpenOrderData = null;
        resetBillingOverrideFields();
        updateCart();
        showProfileToast("Order saved successfully.");
        const refreshes=[loadTables(),updateOrdersTable()];
        if(hasPermission("dashboard","view"))refreshes.push(updateDashboard());
        await Promise.allSettled(refreshes);
        if (manualKotPrint) await printBillingKOTForOrder(result.order.id);
        else if (appSettings.kotEnabled !== false && orderKotPrintMode === "save") Promise.resolve().then(() => printKOT(result.order.id,undefined,undefined,{auto:true})).catch(error => console.warn("Kitchen ticket print failed:", error));
        return { success: true, orderId: Number(result.order.id) };
    } catch (error) {
        console.error(error);
        const isEditingClosedBill = String(openOrderData?.order?.status || "").toLowerCase() === "completed";
        alert((isEditingClosedBill ? "Failed to save bill changes: " : "Failed to save open order: ") + error.message);
        return { success: false, error };
    }
}

async function printBillingKOTForOrder(orderId){
    const id=Number(orderId);
    try{
        if(!Number.isSafeInteger(id)||id<=0)throw new Error("Save the order before printing its KOT.");
        if(appSettings.kotEnabled===false)throw new Error("KOT printing is disabled in Settings.");
        const result=await api(`/orders/${id}/kot`,{method:"POST",body:JSON.stringify({forcePrint:true})});
        if(result?.queued){
            showProfileToast("KOT sent to the mapped counter printer queue.");
            return result;
        }
        const printed=await printKOT(id,undefined,undefined,{quiet:true});
        if(printed?.success)showProfileToast("KOT sent successfully to the mapped kitchen printer(s).");
        return printed;
    }catch(error){
        console.error("Billing KOT print failed:",error);
        showProfileToast("KOT print failed: "+(error.message||"Check the mapped printer and try again."));
        return {success:false,error};
    }
}

async function printBillingKOT(){
    if(!hasPermission("kitchen","print"))return alert("You do not have permission to print KOT tickets.");
    if(appSettings.kotEnabled===false)return alert("KOT printing is disabled in Settings.");
    const button=document.getElementById("billingKotBtn");
    if(button?.disabled)return;
    if(button)button.disabled=true;
    try{
    if(cart.length){
        const result=await saveOpenOrder({manualKotPrint:true});
        if(!result?.success)return;
        return;
    }
    if(!currentOpenOrderId)return alert("Add items to the bill or open a saved order before printing its KOT.");
        await printBillingKOTForOrder(currentOpenOrderId);
    }finally{
        if(button)button.disabled=false;
    }
}

async function payOpenOrder(orderId) {
    try {
        const data = await api(`/orders/${orderId}`);
        currentOpenOrderId = orderId;
        currentOpenOrderData = data;
        const order = data.order;
        cartItemCancellationReasons = [];
        cart = (data.items || []).map(item => ({
            id: item.menu_id || ("order-item-" + item.id),
            variantId: item.variant_id || null,
            cartKey: `${item.variant_id ? `${item.menu_id}:${item.variant_id}` : String(item.menu_id || item.id)}:${(item.options || []).flatMap(set => set.options || []).map(option => String(option.id)).sort().join(",")}`,
            name: item.item_name,
            price: Number(item.price),
            basePrice: Number(item.price)-((item.options||[]).flatMap(set=>set.options||[]).reduce((sum,option)=>sum+Number(option.price||0),0)),
            options: item.options || [],
            quantity: Number(item.quantity),
            orderItemId: Number(item.id),
            savedQuantity: Number(item.quantity),
            unit: item.unit || 'ea',
            taxRate: Number(item.tax_rate ?? 5),
            taxMode: item.tax_mode === 'inclusive' ? 'inclusive' : 'exclusive',
            itemDiscountRuleId: Number(item.item_discount_rule_id)||null,
            isOpenItem: item.is_open_item === true || item.isOpenItem === true
        }));
        orderType = order.order_type || "Dine-in";
        currentBillingPOSModuleKey = order.table_number ? "tableView" : "newOrder";
        selectedPOSChannelKey = getStoredOrderSaleChannelKey(order);
        setOrderType(orderType, true, false);
        if (selectedPOSChannelKey) await loadMenu();
        const tableSelect = document.getElementById("tableNumber");
        if (tableSelect) tableSelect.value = order.table_number || tableSelect.value;
        setBillingPaxForTable(order.table_number, order.pax || 1);
        const discountSelect = document.getElementById("billingDiscountSelect");
        const chargeSelect = document.getElementById("billingChargeSelect");
        if (discountSelect) discountSelect.value = order.marketing_deal_id ? `marketing:${order.marketing_deal_id}` : order.discount_adjustment_id ? String(order.discount_adjustment_id) : "";
        if (chargeSelect) chargeSelect.value = order.charge_adjustment_id ? String(order.charge_adjustment_id) : "";
        setBillingOverrideFieldsFromOrder(order);

        const n = document.getElementById("billingCustomerNameQuick");
        const p = document.getElementById("billingCustomerPhoneQuick");
        const e = document.getElementById("billingCustomerEmailQuick");
        if (n) n.value = order.customer_name || "";
        if (p) p.value = order.customer_phone || "";
        if (e) e.value = order.customer_email || "";
        fillBillingCustomerFields(order);
        const note = document.getElementById("billingOrderNotes");
        if (note) note.value = order.notes || "";
        updateCart();
        showPage("new-order");
        openPayment();
    } catch (error) {
        alert("Unable to open order for payment: " + error.message);
    }
}

window.openBillPreview = function(data) {
    const previousBillSettings = appSettings;
    const savedBillingSettings = data?.billingSettingsSnapshot || data?.billing_settings_snapshot || null;
    if (savedBillingSettings && typeof savedBillingSettings === "object") {
        data = { ...data, billingSettingsSnapshot: savedBillingSettings };
        appSettings = { ...appSettings, ...savedBillingSettings };
    }
    window.currentBillData = data || {};

    const modal = document.getElementById("billModal");
    const isCleanPreview = data?.viewMode === "clean";
    modal?.classList.toggle("bill-preview-sidecar", data?.viewMode === "side-panel");
    modal?.classList.toggle("bill-preview-clean", isCleanPreview);
    modal?.classList.add("bill-preview-receipt");

    const restaurantName = document.getElementById("billRestaurantName");
    if (restaurantName) restaurantName.textContent = billBrandName(appSettings);
    const businessLegalName = document.getElementById("billBusinessLegalName");
    if (businessLegalName) {
        businessLegalName.textContent = String(appSettings.businessLegalName || "").trim();
        businessLegalName.hidden = !businessLegalName.textContent;
    }
    const restaurantLogo = document.getElementById("billRestaurantLogo");
    if (restaurantLogo) {
        const logo = businessLogoUrl();
        restaurantLogo.src = logo;
        restaurantLogo.hidden = !logo;
    }
    const restaurantAddress = document.getElementById("billRestaurantAddress");
    if (restaurantAddress) {
        restaurantAddress.textContent = appSettings.address || "";
        restaurantAddress.hidden = !restaurantAddress.textContent;
    }
    const restaurantPhone = document.getElementById("billRestaurantPhone");
    if (restaurantPhone) {
        restaurantPhone.textContent = appSettings.phone ? `Phone: ${appSettings.phone}` : "";
        restaurantPhone.hidden = !restaurantPhone.textContent;
    }
    const restaurantGstin = document.getElementById("billRestaurantGstin");
    if (restaurantGstin) {
        restaurantGstin.textContent = appSettings.gstin ? `GST#: ${appSettings.gstin}` : "";
        restaurantGstin.hidden = !restaurantGstin.textContent;
    }
    const restaurantFssai = document.getElementById("billRestaurantFssai");
    if (restaurantFssai) {
        restaurantFssai.textContent = appSettings.fssai ? `FSSAI#: ${appSettings.fssai}` : "";
        restaurantFssai.hidden = !restaurantFssai.textContent;
    }
    const customHeader = document.getElementById("billCustomHeader");
    if (customHeader) {
        const configuredHeader = String(appSettings.header || "").trim();
        customHeader.textContent = configuredHeader === "Cafe Management System" ? "" : configuredHeader;
        customHeader.hidden = !customHeader.textContent;
    }
    const invoiceTitle = document.getElementById("billInvoiceTitle");
    if (invoiceTitle) invoiceTitle.textContent = data?.isOpenOrder ? "Order" : "Invoice";
    const customFooter = document.getElementById("billCustomFooter");
    if (customFooter) customFooter.textContent = String(appSettings.footer || "Visit Again!\nThank you.").replace("Thank You!\nVisit Again 😊", "Visit Again!\nThank you.");
    const poweredBy = document.getElementById("billPoweredBy");
    if (poweredBy) {
        poweredBy.textContent = "Powered by Slash";
        poweredBy.hidden = appSettings.showPoweredByCafePilot === false;
    }
    const statusBadge = document.getElementById("billStatusBadge");
    const orderStatus = String(data?.orderStatus || data?.order_status || "").toLowerCase();
    const isCancelled = orderStatus === "cancelled";
    const cancellationReason = String(data?.cancellationReason || data?.cancellation_reason || "").trim();
    const cancellationWatermark = document.getElementById("billCancellationWatermark");
    const cancellationReasonWatermark = document.getElementById("billCancellationReasonWatermark");
    if (cancellationWatermark) {
        cancellationWatermark.hidden = !isCancelled;
        cancellationWatermark.setAttribute("aria-label", cancellationReason
            ? `Cancelled: ${cancellationReason}`
            : "Cancelled");
    }
    if (cancellationReasonWatermark) {
        cancellationReasonWatermark.textContent = cancellationReason;
        cancellationReasonWatermark.hidden = !isCancelled || !cancellationReason;
    }
    if (statusBadge) {
        const method = String(data?.paymentMethod || "").toLowerCase();
        const due = Number(data?.amountDue || 0);
        const collected = Number(data?.amountCollected || 0);
        const state = isCancelled ? "cancelled" : /non.?chargeable/.test(method) ? "paid" : due <= 0 ? "paid" : collected > 0 ? "partial" : "open";
        statusBadge.dataset.state = state;
        statusBadge.textContent = state === "cancelled" ? "CANCELLED" : state === "paid" ? (/non.?chargeable/.test(method) ? "NON-CHARGEABLE" : "PAID") : state === "partial" ? "PARTIALLY PAID" : "UNPAID";
    }

    const fallbackItems = Number(data?.orderId) === Number(currentOrderForDetails?.order?.id)
        ? currentOrderForDetails?.items
        : [];
    const sourceItems = Array.isArray(data?.items) && data.items.length ? data.items : fallbackItems;
    const billOrder = Number(data?.orderId) === Number(currentOrderForDetails?.order?.id)
        ? currentOrderForDetails.order
        : { order_number: data?.orderNumber, total: data?.total, subtotal: data?.subtotal, gst: data?.gst };
    const items = normalizeOrderBillItems(sourceItems, billOrder);
    const taxBreakdown = Array.isArray(data?.taxBreakdown) ? data.taxBreakdown : buildBillTaxBreakdown(items, data.discount, data.gst);
    window.currentBillData = { ...data, items, taxBreakdown };
    const totalQuantity = items.reduce((sum, item) => sum + Math.max(0, Number(item.quantity || 0)), 0);
    const customerCode = data?.customerCode || (data?.customerId ? `#${data.customerId}` : "");
    const printToken = document.getElementById("billPrintToken");
    if (printToken) {
        printToken.textContent = `Token No: ${data.tokenNumber}`;
        printToken.hidden = !data.tokenNumber;
    }
    setText("billPrintGuestName", data?.customerName || "Guest");
    const printCustomerCode = document.getElementById("billPrintCustomerCode");
    if (printCustomerCode) {
        printCustomerCode.textContent = customerCode;
        printCustomerCode.hidden = !customerCode;
    }
    setText("billPrintInvoiceNumber", `${data?.isOpenOrder ? "Order" : "Invoice"} ${data?.invoiceNumber || data?.orderNumber || "—"}`);
    setText("billPrintItemCount", `${items.length} ${items.length === 1 ? "item" : "items"} (${totalQuantity} Qty)`);
    setText("billPrintDate", data?.date || formatPOSDateTime());
    const printCashier = document.getElementById("billPrintCashier");
    if (printCashier) {
        printCashier.textContent = data?.cashierName || "";
        printCashier.hidden = !printCashier.textContent;
    }
    const orderContext = document.getElementById("billPrintOrderContext");
    if (orderContext) {
        orderContext.textContent = [data?.orderType, data?.tableNumber ? `Table ${data.tableNumber}` : "", Number(data?.pax) > 0 ? `${Number(data.pax)} PAX` : ""].filter(Boolean).join(" · ");
        orderContext.hidden = !orderContext.textContent;
    }
    const itemCount = document.getElementById("billQuickItemCount");
    if (itemCount) itemCount.textContent = `${items.length} ${items.length === 1 ? "item" : "items"}`;
    const subtotalLabel = document.getElementById("billSubtotalLabel");
    if (subtotalLabel) subtotalLabel.textContent = "Sub Total";
    const totalLabel = document.getElementById("billTotalLabel");
    if (totalLabel) totalLabel.textContent = isCleanPreview ? "Bill Total" : "TOTAL";
    const nameHeader = document.getElementById("billItemNameHeader");
    if (nameHeader) nameHeader.textContent = isCleanPreview ? "Name" : "Item";
    const rateHeader = document.getElementById("billItemRateHeader");
    if (rateHeader) rateHeader.textContent = isCleanPreview ? "Rate" : "Price";
    const amountHeader = document.getElementById("billItemAmountHeader");
    if (amountHeader) amountHeader.textContent = isCleanPreview ? "Amount" : "Total";

        const billActions =
        document.querySelector(
            "#billModal .bill-actions"
        );

    if (
        billActions &&
        !document.getElementById("thermalPaperWidth")
    ) {

        const paperLabel =
            document.createElement("label");

        paperLabel.style.display =
            "inline-flex";

        paperLabel.style.alignItems =
            "center";

        paperLabel.style.gap =
            "6px";

        paperLabel.style.marginRight =
            "8px";

        paperLabel.innerHTML = `
            <span>Paper:</span>

            <select
                id="thermalPaperWidth"
                style="
                    padding:6px;
                    border:1px solid #ccc;
                    border-radius:6px;
                ">

                <option value="80">
                    80mm
                </option>

                <option value="58">
                    58mm
                </option>

            </select>
        `;

        billActions.insertBefore(
            paperLabel,
            billActions.firstChild
        );

        const savedWidth =
            localStorage.getItem(
                "cafeThermalPaperWidth"
            );

        if (
            savedWidth === "58" ||
            savedWidth === "80"
        ) {
            document.getElementById(
                "thermalPaperWidth"
            ).value = savedWidth;
        }

        document.getElementById(
            "thermalPaperWidth"
        ).addEventListener(
            "change",
            function() {

                localStorage.setItem(
                    "cafeThermalPaperWidth",
                    this.value
                );

            }
        );

    }

    if (!modal) {
        appSettings = previousBillSettings;
        alert("Bill modal not found.");
        return;
    }

    document.getElementById("billOrderNumber").textContent =
        data.orderNumber || "-";

    const invoiceRow = document.getElementById("billInvoiceRow");
    if (invoiceRow) invoiceRow.style.display = data.invoiceNumber ? "flex" : "none";
    setText("billInvoiceNumber", data.invoiceNumber || "-");

    document.getElementById("billDate").textContent =
        data.date || formatPOSDateTime();

    document.getElementById("billOrderType").textContent =
        data.isOpenOrder ? `OPEN ORDER · ${data.orderType || "-"}` : data.orderType || "-";

    document.getElementById("billTableNumber").textContent =
        data.tableNumber ? `${data.tableNumber}${Number(data.pax) > 0 ? ` · ${Number(data.pax)} PAX` : ""}` : "-";

    document.getElementById("billSubtotal").textContent =
        money(data.subtotal || 0);

    const billDiscountRow = document.getElementById("billDiscountRow");
    const billDiscountAmount = Number(data.discount || 0);
    if (billDiscountRow) {
        billDiscountRow.style.display = billDiscountAmount > 0 ? "flex" : "none";
        const label = document.getElementById("billDiscountLabel");
        if (label) label.textContent = data.discountName ? `Discount · ${data.discountName}` : "Discount";
        const amount = document.getElementById("billDiscountAmount");
        if (amount) amount.textContent = `−${money(billDiscountAmount)}`;
    }

    const billChargeRow = document.getElementById("billChargeRow");
    const billChargeAmount = Number(data.serviceCharge || 0);
    if (billChargeRow) {
        billChargeRow.style.display = billChargeAmount > 0 ? "flex" : "none";
        const label = document.getElementById("billChargeLabel");
        if (label) label.textContent = data.chargeName ? `Charge · ${data.chargeName}` : "Charges";
        const amount = document.getElementById("billChargeAmount");
        if (amount) amount.textContent = money(billChargeAmount);
    }

    document.getElementById("billGST").textContent =
        money(data.gst || 0);
    const billGstRow = document.getElementById("billGstRow");
    if (billGstRow) billGstRow.style.display = isCleanPreview && Number(data.gst || 0) <= 0 ? "none" : "";
    const billTaxBreakdown = document.getElementById("billTaxBreakdown");
    if (billTaxBreakdown) {
        billTaxBreakdown.innerHTML = taxBreakdown.map(row =>
            `<div><span>${esc(row.component)} ${esc(formatBillTaxRate(row.rate))}% on ${esc(money(row.taxableBase))}</span><strong>${esc(money(row.taxAmount))}</strong></div>`
        ).join("");
        billTaxBreakdown.style.display = taxBreakdown.length ? "block" : "none";
    }
    if (billGstRow) billGstRow.style.display = taxBreakdown.length ? "none" : (isCleanPreview && Number(data.gst || 0) <= 0 ? "none" : "");

    const roundedTotal = Number(data.total || 0);
    const roundingAdjustmentValue = Number(data.roundingAdjustment || 0);
    const unroundedTotal = roundedTotal - roundingAdjustmentValue;
    setText("billTotalLabel", "Bill Total");
    setText("billTotal", money(unroundedTotal));
    setText("billRoundedTotal", money(roundedTotal));
    const roundedTotalRow = document.getElementById("billRoundedTotalRow");
    if (roundedTotalRow) roundedTotalRow.style.display = "flex";

    const billRoundingRow = document.getElementById("billRoundingRow");
    if (billRoundingRow) billRoundingRow.style.display = "none";
    setText("billRounding", money(roundingAdjustmentValue));

    const allocations = Array.isArray(data.paymentAllocations) ? data.paymentAllocations : [];
    const collected = data.amountCollected === undefined
        ? allocations.reduce((sum, payment) => sum + Number(payment.amount || 0), 0)
        : Math.max(0, Number(data.amountCollected || 0));
    const allocationList = document.getElementById("billPaymentAllocations");
    if (allocationList) allocationList.innerHTML = allocations.length
        ? allocations.map(payment => `<div><span>${esc(payment.method || "Payment")}</span><strong>${money(payment.amount || 0)}</strong></div>`).join("")
        : (!data.isOpenOrder && collected > 0 ? `<div><span>${esc(data.paymentMethod || "Payment")}</span><strong>${money(collected)}</strong></div>` : "");
    const paymentMethodLine = document.getElementById("billPaymentMethod");
    if (paymentMethodLine) {
        paymentMethodLine.textContent = "";
        paymentMethodLine.hidden = true;
    }
    const due = data.amountDue === undefined
        ? Math.max(0, Number(data.total || 0) - collected)
        : Math.max(0, Number(data.amountDue || 0));
    setText("billAmountCollected", money(collected));
    setText("billAmountDue", money(due));
    const collectedRow = document.getElementById("billCollectedRow");
    if (collectedRow) collectedRow.style.display = "none";
    const paymentSection = document.getElementById("billPayment");
    if (paymentSection) paymentSection.style.display = data.isOpenOrder ? "none" : "block";

    const tableRow = document.getElementById("billTableRow");

    if (tableRow) {
        tableRow.style.display =
            data.tableNumber ? "block" : "none";
    }

    const billCustomerRow =
        document.getElementById("billCustomerRow");

    const billCustomerDetails =
        document.getElementById("billCustomerDetails");

    const customerParts = [];

    if (data.customerName) customerParts.push(data.customerName);
    if (data.customerPhone) customerParts.push(data.customerPhone);
    if (data.customerEmail) customerParts.push(data.customerEmail);
    if (data.customerGstin) customerParts.push("GSTIN: " + data.customerGstin);
    if (data.customerBirthDate) customerParts.push("DOB: " + data.customerBirthDate);
    if (data.customerAddress) customerParts.push(data.customerAddress);
    if (data.customerCity) customerParts.push(data.customerCity);
    if (data.customerState) customerParts.push(data.customerState);

    if (billCustomerRow && billCustomerDetails) {
        billCustomerRow.style.display =
            customerParts.length ? "block" : "none";
        billCustomerDetails.textContent =
            customerParts.join(" • ");
    }

    const body = document.getElementById("billItemsBody");

    if (body) {

        body.innerHTML = "";

        items.forEach(function(item, index) {
            const row = document.createElement("tr");
            const qty = Number(item.quantity || 0);
            const price = Number(item.price || 0);
            const lineTotal = Number(item.lineTotal) > 0 || price === 0 ? Number(item.lineTotal || 0) : qty * price;
            const optionText = formatItemOptionNames(item.options);
            const unit = String(item.unit || "ea").trim();
            const name = appSettings.uppercaseItems ? String(item.name || "-").toUpperCase() : String(item.name || "-");
            row.className = "bill-print-item-row";
            row.innerHTML = `<td colspan="3"><strong>${index + 1}. ${esc(name)}</strong><small>${qty} @ ${esc(money(price))}/${esc(unit)}</small>${Number(item.itemDiscountAmount||0)>0?`<small class="bill-print-item-discount">${esc(item.itemDiscountName||"Item discount")} · −${esc(money(item.itemDiscountAmount))}</small>`:""}${optionText ? `<small class="bill-print-item-options">${esc(optionText)}</small>` : ""}</td><td class="bill-print-item-total">${esc(money(lineTotal))}</td>`;
            body.appendChild(row);
        });
    }

    modal.style.display = "flex";
    appSettings = previousBillSettings;
};


window.closeBillModal = function() {

    const modal = document.getElementById("billModal");

    if (modal) {
        modal.style.display = "none";
        modal.classList.remove("bill-preview-sidecar");
        modal.classList.remove("bill-preview-clean");
    }

};


window.printBill = function() {

    window.printThermalBill({ manual: true });
};

  const width =
    document.getElementById(
        "thermalPaperWidth"
    )?.value ||
    localStorage.getItem(
        "cafeThermalPaperWidth"
    ) ||
    "80";

window.printThermalBill = async function(options = {}) {
    const data = window.currentBillData;
    const manualPrint = options.manual === true;
    const billSettings = { ...appSettings, ...(data?.billingSettingsSnapshot || data?.billing_settings_snapshot || {}) };
    billSettings.restaurantName = billBrandName(billSettings);
    billSettings.businessLogoUrl = String(billSettings.businessLogoUrl || currentUser?.logo_url || billSettings.logoUrl || "").trim();
    const configuredBillCopies = Math.min(20, Math.max(0, Math.floor(Number(billSettings.billCopies) || 0)));
    const billCopies = manualPrint && configuredBillCopies === 0 ? 1 : configuredBillCopies;
    if (!data) return alert("No bill is available to print.");
    if (!manualPrint && billCopies === 0) { showProfileToast("Automatic bill printing skipped · copies set to 0"); return; }

    if ((options.auto || !(window.cafePrinters || []).some(printer => printer.is_default && printer.active !== false)) && data.orderId) {
        try { window.cafePrinters = await api("/printers?source=order"); }
        catch (error) { showProfileToast("Could not load an order printer: " + error.message); return; }
    }

    const defaultPrinter = (window.cafePrinters || []).find(function(printer) {
        return printer.is_default && printer.active !== false;
    });

    if (!defaultPrinter) {
        showProfileToast("No default bill printer is configured. Open Printer settings and select a default printer.");
        return;
    }

    const markBillPrinted=async()=>{
        if(data.orderId&&!data.isOpenOrder){
            await api(`/orders/${Number(data.orderId)}/printed`,{method:"POST"});
            if(Array.isArray(currentOrders)){const order=currentOrders.find(item=>Number(item.id)===Number(data.orderId));if(order)order.bill_printed_at=order.bill_printed_at||new Date().toISOString();}
        }
    };
    const source=data.orderId?"?source=order":"";
    try {
        // LOCAL = Windows installed printer. Print directly through the local Slash POS Printer Service.
        if (defaultPrinter.connection_type === "local") {
            const receipt = receiptTextWithBillingSnapshot(data, defaultPrinter.paper_width || billSettings.paperWidth || "80");
            if (window.cafePOSDesktop?.saveReceiptPdf && /microsoft print to pdf/i.test(defaultPrinter.name)) {
                const result = await window.cafePOSDesktop.saveReceiptPdf({
                    kind: "invoice",
                    bill: data,
                    settings: { ...billSettings, businessLogoUrl: billSettings.businessLogoUrl || businessLogoUrl() }
                });
                if (!result?.success || !result.outputFile) throw new Error(result?.error || "Could not create the invoice PDF.");
                await markBillPrinted();
                showProfileToast((data.isOpenOrder ? "Proforma PDF saved to " : "Invoice PDF saved to ") + result.outputFile);
                return;
            }
            if (window.cafePOSDesktop?.printReceipt) {
                const result = await window.cafePOSDesktop.printReceipt({
                    printerName: defaultPrinter.name,
                    receipt,
                    paperWidth: defaultPrinter.paper_width || billSettings.paperWidth || "80",
                    copies: billCopies,
                    fontSize: billSettings.billPrintFontSize || 10,
                    bold: true
                });
                if (!result?.success) throw new Error(result?.error || "Windows could not send the bill to the selected printer.");
                await markBillPrinted();
                showProfileToast(`Bill sent to ${result.printerName || defaultPrinter.name}.`);
                return;
            }
            const serviceUrl = window.CAFE_PRINT_SERVICE_URL || "http://127.0.0.1:18181";
            const response = await fetch(serviceUrl + "/print", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ printerName: defaultPrinter.name, receipt, paperWidth: defaultPrinter.paper_width || billSettings.paperWidth || "80", fontSize: billSettings.billPrintFontSize || 10, bold: true, copies: billCopies })
            });
            const result = await response.json().catch(function(){ return {}; });
            if (!response.ok) throw new Error(result.error || "Windows print service rejected the job.");
            await markBillPrinted();
            showProfileToast(result.outputFile ? "PDF saved to " + result.outputFile : "Bill sent to " + defaultPrinter.name + ".");
            return;
        }

        if (defaultPrinter.connection_type === "network") {
            await api("/printers/" + defaultPrinter.id + "/print"+source, {
                method: "POST",
                body: JSON.stringify({ receipt: data, settings: billSettings, copies: billCopies })
            });
            await markBillPrinted();
            showProfileToast("Bill sent to " + defaultPrinter.name + ".");
            return;
        }

        if (defaultPrinter.connection_type === "bluetooth") {
            const receipt = receiptTextWithBillingSnapshot(data, defaultPrinter.paper_width || billSettings.paperWidth || "80");
            for (let copy = 0; copy < billCopies; copy++) await sendBluetoothPrinterText(defaultPrinter, receipt, false, { fontSize: billSettings.billPrintFontSize || 10, bold: true });
            await markBillPrinted();
            showProfileToast("Bill sent to " + defaultPrinter.name + ".");
            return;
        }

        throw new Error("Unsupported printer connection type.");
    } catch (error) {
        console.error("Direct bill printing failed:", error);
        showProfileToast("Could not print to " + defaultPrinter.name + ": " + error.message);
    }
};

// ==========================================
// ORDERS
// ==========================================

function focusOrdersBarcodeSearch() {
    const search = document.getElementById("ordersSearch");
    if (!search) return;
    search.focus();
    search.select();
}

function refreshMyOrders() {
    window.__ordersForceFullRefresh = true;
    return updateOrdersTable(true, true);
}

function isAdvanceOrder(order) {
    return order?.is_advance_order === true || Number(order?.is_advance_order) === 1
        || Boolean(order?.scheduled_for || order?.scheduled_at || order?.advance_order_date);
}

function renderInStoreOrderCard(order, selected, dueOrder) {
    const id = Number(order.id);
    const channel = String(order.sales_channel_name || order.sale_channel || order.order_type || "In-Store");
    const qr = isQrTrackedOrder(order);
    const takeaway = String(order.order_type || "").toLowerCase() === "takeaway";
    const badgeIcon = qr
        ? '<path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h-3zM18 18h3v3h-3z"/>'
        : takeaway ? '<path d="M5 8h14l1 13H4L5 8zM9 9V6a3 3 0 0 1 6 0v3"/>'
        : '<path d="M4 12h16M6 12a6 6 0 0 0 12 0M9 18l-2 3m8-3 2 3M9 8V5m6 3V5"/>';
    let preview = order.item_preview || order.items || [];
    if (typeof preview === "string") {
        try { preview = JSON.parse(preview); } catch (_) { preview = []; }
    }
    if (!Array.isArray(preview)) preview = [];
    const itemText = preview.slice(0, 3).map(item => {
        const name = item.name || item.item_name;
        return name ? `${Number(item.quantity || 1)} x ${name}` : "";
    }).filter(Boolean).join(" · ") + (preview.length > 3 ? " · …" : "");
    const number = String(order.order_number || id);
    const date = order.created_at && getPOSDateKey(order.created_at) !== getPOSDateKey()
        ? formatPOSDateTime(order.created_at) : formatPOSTime(order.created_at);
    const badgeClass = qr ? "qr" : takeaway ? "takeaway" : "dine-in";
    const status = String(order.status || "Open");
    return `<article class="order-list-card ${selected ? "selected" : ""}" data-order-id="${id}" role="listitem">
        <button type="button" class="order-list-card-open" onclick="viewOrder(${id})" aria-label="Open order ${esc(number)}" aria-pressed="${selected}">
            <span class="orders-card-identity">
                <span class="orders-card-badge ${badgeClass}" aria-hidden="true"><svg viewBox="0 0 24 24">${badgeIcon}</svg></span>
                <span class="orders-card-labels"><strong>${number.startsWith("#") ? esc(number) : "#" + esc(number)}</strong>
                <small>Sale Channel (${esc(channel)})${date ? ` · ${esc(date)}` : ""}</small></span>
            </span>
            <span class="orders-card-preview">${itemText ? esc(itemText) : ""}</span>
            ${dueOrder ? `<span class="orders-card-due">${money(getOrderAmountDue(order))}</span>` : ""}
        </button>
        ${qr && !["completed", "cancelled"].includes(status.toLowerCase()) ? renderQrOrderListAction(order) : ""}
    </article>`;
}

function getOrderAmountDue(order) {
    const reportedDue = Number(order?.amount_due);
    if (Number.isFinite(reportedDue)) return Math.max(0, reportedDue);
    if (/non.?chargeable/i.test(String(order?.payment_method || ""))) return 0;
    const total = Number(order?.total || 0);
    const collected = Number(order?.amount_collected || 0);
    return Math.max(0, Math.round((total - collected) * 100) / 100);
}

async function updateOrdersTable(refresh = true, refreshSelectedDetails = true) {
    try {
        const ordersFrom = document.getElementById("ordersDateFrom")?.value || "";
        const ordersTo = document.getElementById("ordersDateTo")?.value || "";
        const ordersParams = new URLSearchParams({ scope: "my-orders" });
        if (ordersFrom) ordersParams.set("from", ordersFrom);
        if (ordersTo) ordersParams.set("to", ordersTo);
        const ordersQuery = ordersParams.toString();
        const businessId = Number(currentUser?.business_id || 0);
        const todayKey = !ordersFrom && !ordersTo ? getPOSDateKey() : "";
        const queryKey = `${businessId}|${todayKey}|${ordersQuery}`;
        const cacheMatchesQuery = Array.isArray(currentOrders) && window.__ordersQueryKey === queryKey;
        const fullRefreshDue = !cacheMatchesQuery || window.__ordersForceFullRefresh === true ||
            !Number(window.__ordersLastFullRefreshAt || 0) || Date.now() - Number(window.__ordersLastFullRefreshAt || 0) >= 10 * 60 * 1000;
        const shouldFetch = refresh || !cacheMatchesQuery;
        let orderListChanged = false;

        if (shouldFetch) {
            const full = fullRefreshDue;
            const cursor = full ? "" : String(window.__ordersUpdatedAfter || "");
            const requestParams = new URLSearchParams(ordersQuery);
            if (cursor) requestParams.set("updatedAfter", cursor);
            const requestKey = `${queryKey}|${full ? "full" : cursor}`;
            let request = window.__ordersListRequestKey === requestKey ? window.__ordersListRequest : null;

            if (!request) {
                window.__ordersPendingQueryKey = queryKey;
                request = api("/orders?" + requestParams.toString()).then(rows => ({
                    rows: Array.isArray(rows) ? rows : [],
                    full,
                    queryKey
                }));
                window.__ordersListRequest = request;
                window.__ordersListRequestKey = requestKey;
            }

            try {
                const result = await request;
                if (window.__ordersPendingQueryKey !== queryKey) return;
                if (result.full) {
                    currentOrders = result.rows;
                    window.__ordersLastFullRefreshAt = Date.now();
                    window.__ordersForceFullRefresh = false;
                } else {
                    const byId = new Map((Array.isArray(currentOrders) ? currentOrders : []).map(order => [Number(order.id), order]));
                    result.rows.forEach(order => byId.set(Number(order.id), { ...byId.get(Number(order.id)), ...order }));
                    currentOrders = [...byId.values()].sort((left, right) => (Date.parse(right.created_at || "") || 0) - (Date.parse(left.created_at || "") || 0));
                }
                window.__ordersQueryKey = queryKey;
                // A short overlap protects against clock skew and updates committed while the request was in flight.
                const serverTime = Date.parse(window.__ordersServerTime || "") || Date.now();
                window.__ordersUpdatedAfter = new Date(serverTime - 5000).toISOString();
                orderListChanged = result.full || result.rows.some(order => Number(order.id) === Number(window.selectedOrderId));
            } finally {
                if (window.__ordersListRequest === request) {
                    window.__ordersListRequest = null;
                    window.__ordersListRequestKey = "";
                }
            }
        }
        const list = document.getElementById("ordersTableBody");
        if (!list) return;
        renderOrderFilterOptions();
        const allOrders = Array.isArray(currentOrders) ? currentOrders : [];
        const group = order => {
            const status = String(order.status || "").toLowerCase();
            return status === "completed" ? "closed" : status === "cancelled" ? "cancelled" : "open";
        };
        const hasAmountDue = order => group(order) === "closed" && getOrderAmountDue(order) > 0;
        const openOrders = allOrders.filter(order => group(order) === "open");
        const closedOrders = allOrders.filter(order => group(order) === "closed" && !hasAmountDue(order));
        const amountDueOrders = allOrders.filter(hasAmountDue);
        const cancelledOrders = allOrders.filter(order => group(order) === "cancelled");
        const advanceOrders = allOrders.filter(isAdvanceOrder);
        const statusFilter = document.getElementById("ordersStatusFilter")?.value || "";
        const activeTab = window.currentOrdersTab || "open";
        document.querySelectorAll(".orders-tab-btn").forEach(btn => {
            const active = btn.dataset.tab === (statusFilter || activeTab);
            btn.classList.toggle("active", active);
            btn.setAttribute("aria-selected", String(active));
        });
        const selectedGroup = statusFilter || activeTab;
        const baseOrders = allOrders.filter(order => {
            if (selectedGroup === "advance") return isAdvanceOrder(order);
            if (selectedGroup === "amount_due") return hasAmountDue(order);
            if (selectedGroup === "closed") return group(order) === "closed" && !hasAmountDue(order);
            return group(order) === selectedGroup;
        });
        const query = String(document.getElementById("ordersSearch")?.value || "").trim().toLocaleLowerCase();
        const fromDate = document.getElementById("ordersDateFrom")?.value || "";
        const toDate = document.getElementById("ordersDateTo")?.value || "";
        const channel = String(document.getElementById("ordersChannelFilter")?.value || "").toLocaleLowerCase();
        const paymentMode = document.getElementById("ordersPaymentFilter")?.value || "";
        const localDateKey = value => {
            return getPOSDateKey(value);
        };
        const visibleOrders = baseOrders.filter(order => {
            const orderDate = localDateKey(order.created_at);
            const searchMatch = !query || [order.order_number,order.id,order.order_type,order.table_number,order.pax,order.status,order.payment_method,order.customer_name,order.customer_phone].some(value => String(value || "").toLocaleLowerCase().includes(query));
            const dateMatch = (!fromDate || orderDate >= fromDate) && (!toDate || orderDate <= toDate);
            const channelMatch = !channel || String(order.sale_channel || order.order_type || "").toLocaleLowerCase() === channel;
            const methods = Array.isArray(order.payment_modes) ? order.payment_modes.map(value => String(value || "").trim().toLocaleLowerCase()).filter(Boolean) : [];
            const method = String(order.payment_method || "").trim().toLocaleLowerCase();
            const paymentMatch = !paymentMode || (paymentMode === "__unpaid" ? !methods.length && (!method || method === "unpaid" || method === "partially paid") : methods.includes(paymentMode.toLocaleLowerCase()) || method === paymentMode.toLocaleLowerCase());
            return searchMatch && dateMatch && channelMatch && paymentMatch;
        });
        const title = document.getElementById("ordersListTitle");
        if (title) title.textContent = `${statusFilter || activeTab} orders`.replace(/^./, value => value.toUpperCase());
        const count = document.getElementById("ordersResultCount");
        if (count) count.textContent = `${visibleOrders.length} ${visibleOrders.length === 1 ? "order" : "orders"}`;
        list.innerHTML = visibleOrders.map(order => {
            const selected = Number(window.selectedOrderId) === Number(order.id);
            return renderInStoreOrderCard(order, selected, hasAmountDue(order));
        }).join("") || (selectedGroup === "advance"
            ? '<div class="orders-empty-state"><strong>No advance orders available</strong><small>Scheduled orders will appear here when supported by the POS.</small></div>'
            : '<div class="orders-empty-state"><strong>No matching orders</strong><small>Try changing the search or filters.</small></div>');

        const openCount = document.getElementById("openOrdersCount");
        const closedCount = document.getElementById("closedOrdersCount");
        const cancelledCount = document.getElementById("cancelledOrdersCount");
        const amountDueCount = document.getElementById("amountDueOrdersCount");
        if (openCount) openCount.textContent = openOrders.length;
        if (closedCount) closedCount.textContent = closedOrders.length;
        if (cancelledCount) cancelledCount.textContent = cancelledOrders.length;
        if (amountDueCount) amountDueCount.textContent = amountDueOrders.length;
        const advanceCount = document.getElementById("advanceOrdersCount");
        if (advanceCount) advanceCount.textContent = advanceOrders.length;

        const selectedVisible = visibleOrders.find(order => Number(order.id) === Number(window.selectedOrderId));
        if (selectedVisible && refresh && refreshSelectedDetails && orderListChanged) {
            await viewOrder(selectedVisible.id);
            lastOrderDetailsRefreshAt = Date.now();
        } else if (window.selectedOrderId && !selectedVisible) {
            closeOrderDetails();
        }
    } catch (error) {
        console.error("Orders failed:", error);
    }
}

function renderOrderFilterOptions() {
    const channelSelect = document.getElementById("ordersChannelFilter");
    if (channelSelect) {
        const selected = channelSelect.value;
        const channels = [...new Set(["Dine-in","Takeaway",...(currentOrders || []).map(order => String(order.sale_channel || order.order_type || "").trim()).filter(Boolean)])];
        channelSelect.innerHTML = '<option value="">All channels</option>' + channels.map(channel => `<option value="${esc(channel)}">${esc(channel)}</option>`).join("");
        if (channels.includes(selected)) channelSelect.value = selected;
    }
    const paymentSelect = document.getElementById("ordersPaymentFilter");
    if (paymentSelect) {
        const selected = paymentSelect.value;
        const modes = normalizePaymentModes(appSettings.paymentModes).map(mode => mode.name);
        paymentSelect.innerHTML = '<option value="">All payment modes</option><option value="__unpaid">Unpaid</option>' + modes.map(mode => `<option value="${esc(mode)}">${esc(mode)}</option>`).join("");
        if (["__unpaid",...modes].includes(selected)) paymentSelect.value = selected;
    }
}

function filterOrders() {
    syncOrdersFilterToggle();
    updateOrdersTable(false);
}

function toggleOrdersFilters() {
    const panel = document.getElementById("ordersFilterBar");
    const button = document.getElementById("ordersFilterToggle");
    if (!panel || !button) return;
    const expanded = panel.hidden;
    panel.hidden = !expanded;
    button.setAttribute("aria-expanded", String(expanded));
    button.title = expanded ? "Hide order filters" : "Show order filters";
    button.classList.toggle("expanded", expanded);
}

function syncOrdersFilterToggle() {
    const badge = document.getElementById("ordersFilterBadge");
    if (!badge) return;
    const activeCount = ["ordersStatusFilter", "ordersDateFrom", "ordersDateTo", "ordersChannelFilter", "ordersPaymentFilter"]
        .filter(id => String(document.getElementById(id)?.value || "").trim()).length;
    badge.textContent = String(activeCount);
    badge.hidden = activeCount === 0;
    document.getElementById("ordersFilterToggle")?.classList.toggle("has-active-filters", activeCount > 0);
}

function clearOrdersSearch() {
    const input = document.getElementById("ordersSearch");
    if (input) input.value = "";
    updateOrdersTable(false);
    input?.focus();
}

function resetOrdersFilters() {
    ["ordersSearch","ordersDateFrom","ordersDateTo","ordersChannelFilter","ordersPaymentFilter","ordersStatusFilter"].forEach(id => {
        const input = document.getElementById(id);
        if (input) input.value = "";
    });
    syncOrdersFilterToggle();
    switchOrdersTab("open");
}

function downloadOrdersCSV() {
    const orders = (Array.isArray(currentOrders) ? currentOrders : []).filter(order => {
        const statusFilter = document.getElementById("ordersStatusFilter")?.value || window.currentOrdersTab || "open";
        const status = String(order.status || "").toLowerCase();
        const group = status === "completed" ? "closed" : status === "cancelled" ? "cancelled" : "open";
        const dueOrder = group === "closed" && getOrderAmountDue(order) > 0;
        const inSelectedBucket = statusFilter === "amount_due" ? dueOrder : group === statusFilter && !(statusFilter === "closed" && dueOrder);
        if (!inSelectedBucket) return false;
        const dateKey = getPOSDateKey(order.created_at);
        const from = document.getElementById("ordersDateFrom")?.value || "";
        const to = document.getElementById("ordersDateTo")?.value || "";
        const channel = String(document.getElementById("ordersChannelFilter")?.value || "").toLowerCase();
        const payment = document.getElementById("ordersPaymentFilter")?.value || "";
        const methods = Array.isArray(order.payment_modes) ? order.payment_modes.map(value => String(value || "").trim().toLowerCase()).filter(Boolean) : [];
        const method = String(order.payment_method || "").trim().toLowerCase();
        const query = String(document.getElementById("ordersSearch")?.value || "").trim().toLowerCase();
        return (!from || dateKey >= from) && (!to || dateKey <= to) && (!channel || String(order.sale_channel || order.order_type || "").toLowerCase() === channel) && (!payment || (payment === "__unpaid" ? !methods.length && (!method || method === "unpaid" || method === "partially paid") : methods.includes(payment.toLowerCase()) || method === payment.toLowerCase())) && (!query || [order.order_number,order.id,order.order_type,order.table_number,order.pax,order.status,order.payment_method,methods.join(" "),order.customer_name,order.customer_phone].some(value => String(value || "").toLowerCase().includes(query)));
    });
    if (!orders.length) return alert("No orders match the current filters.");
    const columns = [["Order number","order_number"],["Order ID","id"],["Date","created_at"],["Status","status"],["Sale channel","sale_channel"],["Table","table_number"],["PAX","pax"],["Customer","customer_name"],["Phone","customer_phone"],["Payment mode","payment_method"],["Subtotal","subtotal"],["Discount","discount"],["Charges","service_charge"],["GST","gst"],["Total","total"],["Amount due","amount_due"]];
    const cell = value => '"' + String(value ?? "").replace(/"/g, '""') + '"';
    const csv = "\uFEFF" + [columns.map(([label]) => label),...orders.map(order => columns.map(([,key]) => key === "created_at" && order[key] ? formatPOSDateTime(order[key]) : key === "payment_method" && Array.isArray(order.payment_modes) && order.payment_modes.length ? order.payment_modes.join(" + ") : order[key]))].map(row => row.map(cell).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv],{type:"text/csv;charset=utf-8"}));
    const link = document.createElement("a");
    link.href = url;
    link.download = `cafe-pos-orders-${getPOSDateKey()}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url),1000);
}

window.switchOrdersTab = function(tab) {
    window.currentOrdersTab = ["closed","cancelled","amount_due","advance"].includes(tab) ? tab : "open";
    const statusFilter = document.getElementById("ordersStatusFilter");
    if (statusFilter) statusFilter.value = "";
    document.querySelectorAll(".orders-tab-btn").forEach(btn => {
        const active = btn.dataset.tab === window.currentOrdersTab;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", String(active));
    });
    updateOrdersTable(false);
};

async function viewOrderActivity(orderId) {
    const modal = document.getElementById("orderActivityModal");
    const list = document.getElementById("orderActivityList");
    const title = document.getElementById("orderActivityTitle");
    if (!modal || !list) return;
    const order = (currentOrders || []).find(item => Number(item.id) === Number(orderId));
    if (title) title.textContent = `Activity Log · ${order?.order_number || `Order #${orderId}`}`;
    list.innerHTML = '<p class="access-muted">Loading activity…</p>';
    modal.style.display = "flex";
    try {
        const result = await api(`/orders/${Number(orderId)}/activity`);
        const entries = Array.isArray(result.activities) ? result.activities : [];
        list.innerHTML = entries.length ? entries.map(item => `
            <article class="order-activity-entry">
                <span class="order-activity-marker" aria-hidden="true"></span>
                <div class="order-activity-copy"><strong>${esc(item.event_type || "Order updated")}</strong><p>${esc(item.description || "-")}</p><small>${esc(item.actor || "Staff")} · ${esc(item.created_at ? formatPOSDateTime(item.created_at) : "-")}</small></div>
            </article>`).join("") : '<p class="access-muted">No activity has been recorded for this order.</p>';
    } catch (error) {
        list.innerHTML = `<p class="access-muted">Unable to load activity: ${esc(error.message)}</p>`;
    }
}

function closeOrderActivity() {
    const modal = document.getElementById("orderActivityModal");
    if (modal) modal.style.display = "none";
}

let orderActionMenuDismissListener = null;
function closeOrderDetailsMenu() {
    const menu = document.getElementById("orderDetailsMoreMenu");
    const button = document.getElementById("orderDetailsMoreButton");
    if (menu) menu.hidden = true;
    if (button) button.setAttribute("aria-expanded", "false");
    if (orderActionMenuDismissListener) {
        document.removeEventListener("click", orderActionMenuDismissListener);
        orderActionMenuDismissListener = null;
    }
}
function toggleOrderDetailsMenu(event) {
    event?.stopPropagation();
    const menu = document.getElementById("orderDetailsMoreMenu");
    const button = document.getElementById("orderDetailsMoreButton");
    if (!menu || !button) return;
    if (!menu.hidden) return closeOrderDetailsMenu();
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    orderActionMenuDismissListener = event => {
        if (!event.target.closest(".orders-detail-more-wrap")) closeOrderDetailsMenu();
    };
    setTimeout(() => document.addEventListener("click", orderActionMenuDismissListener), 0);
}
function focusOrderInfo() {
    closeOrderDetailsMenu();
    if (window.__myOrdersDetailMode === "kot") {
        window.__myOrdersKotRequestToken = (window.__myOrdersKotRequestToken || 0) + 1;
        setMyOrdersDetailMode("info");
    }
    const breakdown = document.getElementById("ordersBillBreakdown");
    const button = document.getElementById("ordersInfoToggle");
    if (!breakdown) return;
    breakdown.hidden = !breakdown.hidden;
    if (button) button.setAttribute("aria-expanded", String(!breakdown.hidden));
    if (!breakdown.hidden) breakdown.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

async function openMyOrdersDiscount(orderId) {
    await editOpenOrder(orderId);
    if (Number(currentOpenOrderId) === Number(orderId) && document.getElementById("new-order")?.classList.contains("active-page")) openBillingAdjustmentsDialog();
}
function setMyOrdersDetailMode(mode, orderId = window.selectedOrderId) {
    const kot = mode === "kot";
    window.__myOrdersDetailMode = kot ? "kot" : "info";
    window.__myOrdersKotOrderId = kot ? Number(orderId) : null;
    const content = document.getElementById("orderDetailsContent");
    const inline = document.getElementById("ordersInlineKot");
    const workflow = document.getElementById("qrOrderWorkflow");
    const toggle = document.getElementById("ordersViewToggle");
    const label = document.getElementById("ordersViewToggleLabel");
    const info = document.getElementById("ordersInfoToggle");
    if (content) content.hidden = kot;
    if (inline) inline.hidden = !kot;
    if (workflow && kot) workflow.hidden = true;
    if (!kot && orderId && Number(currentOrderForDetails?.order?.id) === Number(orderId)) renderQrOrderWorkflow(currentOrderForDetails.order);
    if (label) label.textContent = kot ? "Order View" : "KOT View";
    if (toggle) { toggle.setAttribute("aria-label", kot ? "Order view" : "KOT view"); toggle.title = kot ? "Order view" : "KOT view"; toggle.classList.toggle("active", kot); }
    if (info) info.classList.toggle("active", !kot);
}

function toggleMyOrdersKOTView() {
    if (window.__myOrdersDetailMode === "kot") {
        window.__myOrdersKotRequestToken = (window.__myOrdersKotRequestToken || 0) + 1;
        setMyOrdersDetailMode("info");
    } else showMyOrdersKOTView(window.selectedOrderId);
}

function buildInlineKOTCards(tickets,order,id,context){
const groups = new Map();
tickets.forEach(ticket => {
    const number = Number(ticket.ticket_number || 1);
    const group = ticket.kot_group_id ? String(ticket.kot_group_id) : "unassigned";
    const key = `${number}:${group}`;
    if (!groups.has(key)) groups.set(key, { number, group, tickets: [] });
    groups.get(key).tickets.push(ticket);
});
const list = [...groups.values()];
if(context==="table")window.__tableViewKotGroups=list; else window.__myOrdersKotGroups=list;
const canPrint = appSettings.kotEnabled !== false && hasPermission("kitchen", "print");
const canCancel = !["completed", "cancelled"].includes(String(order.status || "").toLowerCase()) &&
    (hasPermission("orders", "edit_open") || hasPermission("orders", "edit"));
return list.map((group, index) => {
    const first = group.tickets[0];
    const groupArg = group.group === "unassigned" ? "'unassigned'" : String(Number(group.group));
    const time = first.created_at ? formatPOSTime(first.created_at) : "";
    const items = group.tickets.map(ticket => {
        const options = formatItemOptionNames(ticket.options);
        const quantity = Number(ticket.quantity || 0);
        return `<div class="orders-inline-kot-item"><span class="orders-item-marker" aria-hidden="true"></span><div><strong>${quantity} x ${esc(ticket.item_name || "Item")}</strong>${options ? `<small>Add-ons: ${esc(options)}</small>` : ""}</div></div>`;
    }).join("");
    const canCancelGroup = canCancel && group.tickets.some(ticket => Number(ticket.order_item_id) > 0 && Number(ticket.quantity) > 0);
    return `<article class="orders-inline-kot-card">
        <div class="orders-inline-kot-main">
            <header><strong>${esc(order.order_number || `#${id}`)}-${group.number}</strong><small>${esc(time)}${first.created_at ? ` · ${esc(getPOSDateKey(first.created_at))}` : ""}</small><span>kot</span></header>
            <div class="orders-inline-kot-items">${items}</div>
        </div>
        <div class="orders-inline-kot-actions">
            <button type="button" onclick="reprintKOTGroup(${id},${groupArg},${group.number})"${canPrint ? "" : " disabled"}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2M7 14h10v7H7z"/></svg><small>Print</small></button>
            <button type="button" onclick="prepareMyOrdersKotCancellation(${id},${index},'${context}')"${canCancelGroup ? "" : " disabled"}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h12l3 3v7M5 3v18h8M8 3v6h8V3M8 17h4m4-2 5 5m0-5-5 5"/></svg><small>Cancel</small></button>
        </div>
    </article>`;
}).join("");
}

function setTableViewKOTMode(orderId,enabled){
    const info=document.getElementById("tableViewOrderInfoContent");
    const body=document.getElementById("tableViewInlineKot");
    const button=document.getElementById("tableViewKotToggle");
    const workflow=document.getElementById("tableViewQrOrderWorkflow");
    if(info)info.hidden=enabled;
    if(body)body.hidden=!enabled;
    if(workflow&&enabled)workflow.hidden=true;
    if(!enabled&&currentOrderForDetails?.order)renderQrOrderWorkflow(currentOrderForDetails.order,"tableViewQrOrderWorkflow",true);
    if(button){
        button.setAttribute("aria-pressed",String(enabled));
        button.querySelector("small").textContent=enabled?"Order View":"KOT View";
    }
    window.__tableViewKotOrderId=enabled?Number(orderId):null;
}

function toggleTableViewKOTView(orderId){
    if(Number(window.__tableViewKotOrderId)===Number(orderId)){
        window.__tableViewKotRequestToken=(window.__tableViewKotRequestToken||0)+1;
        setTableViewKOTMode(orderId,false);
    }else showTableViewKOTView(orderId);
}

async function showTableViewKOTView(orderId){
    const id=Number(orderId),body=document.getElementById("tableViewInlineKot");
    if(!id||!body)return;
    const token=(window.__tableViewKotRequestToken||0)+1;
    window.__tableViewKotRequestToken=token;
    setTableViewKOTMode(id,true);
    const order=currentOrderForDetails?.order||{};
    body.innerHTML='<p class="orders-inline-kot-message">Loading kitchen tickets…</p>';
    try{
        let tickets=await api("/kot?orderId="+encodeURIComponent(id));
        const status=String(order.status||"").toLowerCase();
        const pendingQr=isQrTrackedOrder(order)&&status==="pending";
        if(!tickets?.length&&appSettings.kotEnabled!==false&&status!=="cancelled"&&!pendingQr&&hasPermission("kitchen","print")){
            await api("/orders/"+id+"/kot",{method:"POST"});
            tickets=await api("/kot?orderId="+encodeURIComponent(id));
        }
        if(window.__tableViewKotRequestToken!==token||Number(window.__tableViewKotOrderId)!==id)return;
        if(!Array.isArray(tickets)||!tickets.length){
            window.__tableViewKotGroups=[];
            body.innerHTML='<p class="orders-inline-kot-message">'+(pendingQr?"Waiting for QR order acceptance.":"No kitchen tickets for this order.")+'</p>';
            return;
        }
        body.innerHTML=buildInlineKOTCards(tickets,order,id,"table");
    }catch(error){
        if(window.__tableViewKotRequestToken===token&&Number(window.__tableViewKotOrderId)===id)
            body.innerHTML='<p class="orders-inline-kot-message">Could not load KOT tickets. '+esc(error.message||"Try again.")+'</p>';
    }
}

async function showMyOrdersKOTView(orderId) {
    const id = Number(orderId);
    const body = document.getElementById("ordersInlineKot");
    if (!id || !body) return;
    const token = (window.__myOrdersKotRequestToken || 0) + 1;
    window.__myOrdersKotRequestToken = token;
    setMyOrdersDetailMode("kot", id);
    const order = currentOrderForDetails?.order || (currentOrders || []).find(entry => Number(entry.id) === id) || {};
    if (!body.querySelector(".orders-inline-kot-card")) body.innerHTML = '<p class="orders-inline-kot-message">Loading kitchen tickets…</p>';
    try {
        let tickets = await api(`/kot?orderId=${encodeURIComponent(id)}`);
        const cancelled = String(order.status || "").toLowerCase() === "cancelled";
        const pendingQr = isQrTrackedOrder(order) && String(order.status || "").toLowerCase() === "pending";
        if (!tickets?.length && appSettings.kotEnabled !== false && !cancelled && !pendingQr && hasPermission("kitchen", "print")) {
            await api(`/orders/${id}/kot`, { method: "POST" });
            tickets = await api(`/kot?orderId=${encodeURIComponent(id)}`);
        }
        if (window.__myOrdersKotRequestToken !== token || Number(window.selectedOrderId) !== id || window.__myOrdersDetailMode !== "kot") return;
        if (!Array.isArray(tickets) || !tickets.length) {
            body.innerHTML = `<p class="orders-inline-kot-message">${pendingQr ? "Waiting for QR order acceptance." : "No kitchen tickets for this order."}</p>`;
            window.__myOrdersKotGroups = [];
            return;
        }
        body.innerHTML=buildInlineKOTCards(tickets,order,id,"orders");
    } catch (error) {
        if (window.__myOrdersKotRequestToken === token && window.__myOrdersDetailMode === "kot")
            body.innerHTML = `<p class="orders-inline-kot-message">Couldn’t load KOT tickets. ${esc(error.message || "Try again.")}</p>`;
    }
}

async function prepareMyOrdersKotCancellation(orderId, groupIndex, source="orders") {
    const group = (source==="table"?window.__tableViewKotGroups:window.__myOrdersKotGroups)?.[groupIndex];
    const selected=source==="table"?window.__tableViewKotOrderId:window.selectedOrderId;
    if (!group || Number(selected) !== Number(orderId)) return;
    const quantities = new Map();
    group.tickets.forEach(ticket => {
        const itemId = Number(ticket.order_item_id), quantity = Math.max(0, Number(ticket.quantity) || 0);
        if (itemId && quantity) quantities.set(itemId, (quantities.get(itemId) || 0) + quantity);
    });
    if (!quantities.size) return;
    const order = currentOrderForDetails;
    const originalItems = Array.isArray(order?.items) ? order.items : [];
    const remaining = originalItems.reduce((sum, item) => sum + Math.max(0, Number(item.quantity) || 0), 0) -
        [...quantities.entries()].reduce((sum, [id, quantity]) => sum + Math.min(quantity, Number(originalItems.find(item => Number(item.id) === id)?.quantity || 0)), 0);
    if (remaining <= 0) return showProfileToast("To cancel every item, use Cancel order from More Info.");
    if (!confirm("Review cancellation of this kitchen ticket’s items? You’ll choose a reason before saving.")) return;
    if (!await editOpenOrder(orderId)) return;
    for (const [itemId, requested] of quantities) {
        const item = cart.find(entry => Number(entry.orderItemId) === itemId);
        if (!item) continue;
        const quantity = Math.min(requested, Number(item.quantity) || 0);
        if (!quantity) continue;
        const reasonPromise = requestItemCancellationReason(item);
        const description = document.getElementById("cancelItemDialogDescription");
        if (description) description.textContent = `Remove ${quantity} × ${item.name} from this order? Choose a cancellation reason. `;
        const reason = await reasonPromise;
        if (!reason) break;
        cartItemCancellationReasons.push({ ...makeItemCancellationReasonEntry(item, reason), quantity });
        item.quantity -= quantity;
        if (item.quantity <= 0) cart = cart.filter(entry => entry !== item);
    }
    updateCart();
    showProfileToast("Review the order and save to apply the cancellation.");
}


function isQrTrackedOrder(order) {
    return Boolean(order?.is_qr_order || order?.public_tracking_token) || /^QR-/i.test(String(order?.order_number || ""));
}

function renderQrOrderListAction(order) {
    const status = String(order?.status || "").trim().toLowerCase();
    const orderId = Number(order?.id);
    let label = "";
    let action = "";
    let className = "";
    let permitted = false;
    let permissionHint = "";
    if (status === "pending") {
        label = "Accept";
        action = `updateQrOrderWorkflow(${orderId},'Preparing')`;
        className = "accept";
        permitted = hasPermission("kitchen", "edit");
        permissionHint = "Kitchen edit access is required to accept this order.";
    } else if (status === "preparing") {
        label = "Mark ready";
        action = `updateQrOrderWorkflow(${orderId},'Ready')`;
        className = "ready";
        permitted = hasPermission("kitchen", "edit");
        permissionHint = "Kitchen edit access is required to mark this order ready.";
    } else if (status === "ready") {
        label = "Checkout";
        action = `checkoutQrOrder(${orderId})`;
        className = "checkout";
        permitted = hasPermission("payments", "create") && hasPermission("new_order", "view");
        permissionHint = "Checkout access is required to complete this order.";
    } else {
        return "";
    }
    return `<button type="button" class="qr-order-list-action ${className}" onclick="event.stopPropagation();${action}"${permitted ? "" : ` disabled title="${permissionHint}"`}>${label}</button>`;
}

function renderQrOrderWorkflow(order, panelId = "qrOrderWorkflow", tableView = false) {
    const panel = document.getElementById(panelId);
    if (!panel) return;
    const status = String(order?.status || "").trim().toLowerCase();
    if (!isQrTrackedOrder(order) || ["completed", "cancelled"].includes(status)) {
        panel.hidden = true;
        panel.innerHTML = "";
        return;
    }
    const canAdvance = hasPermission("kitchen", "edit");
    const canCheckout = hasPermission("payments", "create") && hasPermission("new_order", "view");
    let note = "";
    let actionButton = "";
    if (status === "pending") {
        actionButton = `<button type="button" class="big-btn qr-workflow-action-accept" onclick="updateQrOrderWorkflow(${Number(order.id)},'Preparing'${tableView ? ",true" : ""})"${canAdvance ? "" : ' disabled title="Kitchen edit access is required to accept this order."'}>Accept order</button>`;
        note = "New QR order · use Accept on its order card to send the ticket to the kitchen.";
    } else if (status === "preparing") {
        actionButton = `<button type="button" class="big-btn qr-workflow-action-ready" onclick="updateQrOrderWorkflow(${Number(order.id)},'Ready'${tableView ? ",true" : ""})"${canAdvance ? "" : ' disabled title="Kitchen edit access is required to mark this order ready."'}>Mark ready</button>`;
        note = "Accepted · kitchen is preparing this order. Mark it ready from its order card.";
    } else if (status === "ready") {
        note = "Ready · complete checkout from its order card to close this QR order.";
    }
    note = note.replace("use Accept on its order card", "accept it below");
    note = note.replace("Mark it ready from its order card", "use the button here to mark it ready");
    note = note.replace("complete checkout from its order card", "complete checkout below");
    if (status === "ready" && !canCheckout) note += " Ask a cashier with checkout access to complete payment.";
    else if (!canAdvance && status !== "ready") note += " You do not have kitchen edit access for this step.";
    panel.innerHTML = `<div class="qr-order-workflow-copy"><span class="eyebrow">QR ORDER FLOW</span><strong>${esc(note)}</strong></div>${actionButton}`;
    panel.hidden = false;
}

async function updateQrOrderWorkflow(orderId, status, returnToTableView = false) {
    const accepting=String(status||"").toLowerCase()==="preparing";
    if(accepting&&canKitchenReceiveKOTAlerts())primeKOTAlertAudio();
    try {
        const result = await api(`/orders/${Number(orderId)}/qr-status`, { method: "PUT", body: JSON.stringify({ status }) });
        if(accepting&&canKitchenReceiveKOTAlerts()){
            recentQrKitchenAlertAt.set(Number(orderId),Date.now());
            playKOTAlertSound();
            showKOTArrivalToast(1);
        }
        if (accepting && result.kotPrintMode === "accepted" && appSettings.kotEnabled !== false && hasPermission("kitchen", "print")) {
            Promise.resolve().then(()=>printKOT(orderId,undefined,undefined,{auto:true})).catch(error=>console.warn("Accepted QR KOT print failed:",error.message));
        }
        showProfileToast(accepting?"QR order accepted and sent to the kitchen.":"QR order marked ready.");
        const refreshes=[updateOrdersTable(true,false)];
        if(returnToTableView)refreshes.push(loadTables());
        else refreshes.push(viewOrder(orderId));
        if(appSettings.kotEnabled!==false&&hasPermission("kitchen","view"))refreshes.push(loadKOT(false));
        await Promise.allSettled(refreshes);
    } catch (error) {
        alert(error.message || "Could not update this QR order.");
    }
}

async function checkoutQrOrder(orderId) {
    closeOrderDetailsMenu();
    await payOpenOrder(Number(orderId));
}

async function viewOrder(orderId) {

    try {

        const data = await api("/orders/" + Number(orderId));
        let paymentSummary = data.paymentSummary || null;
        if (!paymentSummary) {
            try {
                paymentSummary = await api(`/orders/${Number(orderId)}/payment-summary`);
            } catch (paymentError) {
                console.warn("Could not load order payment summary:", paymentError.message);
            }
        }

        currentOrderForDetails = { ...data, paymentSummary };

        const order =
            data.order;

        window.selectedOrderId = Number(order.id);


        const sourceItems = Array.isArray(data.items) ? data.items : [];
        const items = sourceItems.map(item => {
            const qty = Math.max(1, Number(item.quantity || 1));
            const missingLineValues = Number(item.price || 0) === 0 && Number(item.line_total || 0) === 0;
            if ((Boolean(order.public_tracking_token) || String(order.order_number || "").startsWith("QR-")) && sourceItems.length === 1 && missingLineValues && Number(order.total || 0) > 0) {
                const gross = Number(order.subtotal || 0) + Number(order.gst || 0);
                return { ...item, price: gross / qty, line_total: gross };
            }
            return item;
        });

        const discountAdjustmentName = order.discount_adjustment_name || order.marketing_deal_name || "";
        const chargeAdjustmentName = order.charge_adjustment_name || "";

        const paymentAllocations = Array.isArray(paymentSummary?.allocations) ? paymentSummary.allocations : [];
        const amountCollected = paymentSummary
            ? Math.max(0, Number(paymentSummary.amountCollected || 0))
            : paymentAllocations.reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
        const amountDue = paymentSummary
            ? Math.max(0, Number(paymentSummary.amountDue || 0))
            : Math.max(0, Number(order.total || 0) - amountCollected);


        const box =
            document.getElementById(
                "orderDetailsContent"
            );


        if (!box) {

            return;

        }


        const itemCount = items.reduce((sum, item) => sum + Math.max(1, Number(item.quantity || 1)), 0);
        box.innerHTML = `
            <div class="orders-selected-bill-heading">
                <div><strong>${itemCount} ${itemCount === 1 ? "Item" : "Items"}</strong><small>Sale By: ${esc(order.server_name || order.created_by_name || "—")}</small></div>
                <button id="orderDetailsEditButton" type="button" class="orders-selected-edit" hidden>Edit Items</button>
            </div>
            <div class="orders-selected-scroll">
                <div class="orders-selected-items">
                    ${items.length ? items.map(item => `
                        <div class="orders-selected-item">
                            <span class="orders-item-marker" aria-hidden="true"></span>
                            <span class="orders-selected-item-name">${esc(item.item_name || "Item")}${formatItemOptionNames(item.options) ? `<small>${esc(formatItemOptionNames(item.options))}</small>` : ""}</span>
                            <small>QTY: <b>${String(Math.max(1, Number(item.quantity || 1))).padStart(2, "0")}</b></small>
                            <strong>${money(item.line_total)}</strong>
                        </div>`).join("") : '<p class="orders-selected-no-items">No items recorded.</p>'}
                </div>
                <div id="ordersBillBreakdown" class="orders-bill-breakdown" hidden>
                    <strong>Order details</strong>
                    <dl>
                        <div><dt>Sale channel</dt><dd>${esc(order.sale_channel || order.order_type || "—")}</dd></div>
                        <div><dt>Table</dt><dd>${esc(order.table_number || "—")}${order.table_number && Number(order.pax) > 0 ? ` · ${Number(order.pax)} PAX` : ""}</dd></div>
                        <div><dt>Status</dt><dd>${esc(order.status || "—")}</dd></div>
                        <div><dt>Payment mode</dt><dd>${esc(order.payment_method || "Unpaid")}</dd></div>
                        ${order.non_chargeable_reason ? `<div><dt>Non-chargeable reason</dt><dd>${esc(order.non_chargeable_reason)}</dd></div>` : ""}
                        ${order.customer_name || order.customer_phone || order.customer_email || order.customer_gstin || order.customer_address ? `<div><dt>Customer</dt><dd>${esc([order.customer_name, order.customer_phone, order.customer_email, order.customer_gstin, order.customer_address, order.customer_city, order.customer_state].filter(Boolean).join(" · "))}</dd></div>` : ""}
                        <div><dt>Subtotal</dt><dd>${money(order.subtotal)}</dd></div>
                        <div><dt>GST</dt><dd>${money(order.gst)}</dd></div>
                        ${Number(order.discount || 0) > 0 ? `<div><dt>Discount${discountAdjustmentName ? ` · ${esc(discountAdjustmentName)}` : ""}</dt><dd>−${money(order.discount)}</dd></div>` : ""}
                        ${Number(order.service_charge || 0) > 0 ? `<div><dt>Charges${chargeAdjustmentName ? ` · ${esc(chargeAdjustmentName)}` : ""}</dt><dd>${money(order.service_charge)}</dd></div>` : ""}
                        <div><dt>Total</dt><dd>${money(order.total)}</dd></div>
                        ${paymentAllocations.map(payment => `<div><dt>${esc(payment.method || "Payment")}</dt><dd>${money(payment.amount || 0)}</dd></div>`).join("")}
                        <div><dt>Amount collected</dt><dd>${money(amountCollected)}</dd></div>
                        <div><dt>Amount due</dt><dd>${money(amountDue)}</dd></div>
                    </dl>
                </div>
            </div>`;


        const empty = document.getElementById("orderDetailsEmpty");
        const actions = document.getElementById("orderDetailsActions");
        const title = document.getElementById("orderDetailsPanelTitle");
        const hint = document.getElementById("orderDetailsPanelHint");
        if (empty) empty.hidden = true;
        if (box) box.hidden = false;
        if (title) title.textContent = order.order_number || `Order #${order.id}`;
        if (hint) hint.textContent = `${order.created_at ? formatPOSDateTime(order.created_at) : ""}${order.customer_name ? ` · ${order.customer_name}` : ""}`;
        if (actions) {
            const status = String(order.status || "").toLowerCase();
            const closed = status === "completed";
            const cancelled = status === "cancelled";
            const voidedOrder = String(order.cancellation_event_type || "").toLowerCase() === "order voided";
            const restorePermission = voidedOrder ? "unvoid_sale" : "uncancel_sale";
            const restoreSnapshotAvailable = order.restore_available === true || Number(order.restore_available) === 1;
            const canRestore = cancelled && restoreSnapshotAvailable && isAdminPOSUser() && hasFeaturePermission(restorePermission);
            const restoreLabel = voidedOrder ? "Unvoid order" : "Uncancel order";
            const canEdit = closed
                ? (order.bill_printed_at ? hasPermission("orders", "edit_after_print") || hasPermission("orders", "edit_closed") : hasPermission("orders", "edit_closed"))
                : !cancelled && (hasPermission("orders", "edit_open") || hasPermission("orders", "edit"));
            const canCancel = !cancelled && (closed ? hasPermission("orders", "cancel_closed") : (hasPermission("orders", "edit_open") || hasPermission("orders", "edit")));
            const toolbar = document.getElementById("orderDetailsToolbar");
            const orderIdValue = Number(order.id);
            const isQrOrder = isQrTrackedOrder(order);
            const hasOutstandingBalance = amountDue > 0.009;
            const canTakePayment = !cancelled && (
                (closed && hasOutstandingBalance) ||
                (!closed && (!isQrOrder || status === "ready"))
            );
            const menuItems = [
                `<button type="button" role="menuitem" onclick="closeOrderDetailsMenu();viewOrderBill(${orderIdValue})">🧾 View bill</button>`,
                `<button type="button" role="menuitem" onclick="closeOrderDetailsMenu();viewOrderActivity(${orderIdValue})">◷ Activity</button>`,
                canTakePayment && (!isQrOrder || closed) ? `<button type="button" role="menuitem" onclick="closeOrderDetailsMenu();payOpenOrder(${orderIdValue})">💳 Take payment</button>` : "",
                canEdit ? `<button type="button" role="menuitem" onclick="closeOrderDetailsMenu();editOpenOrder(${orderIdValue})">✎ Edit order</button>` : "",
                canCancel ? `<button type="button" role="menuitem" class="danger" onclick="closeOrderDetailsMenu();cancelOrder(${orderIdValue})">${closed ? "Void order" : "Cancel order"}</button>` : "",
                canRestore ? `<button type="button" role="menuitem" onclick="closeOrderDetailsMenu();restoreCancelledOrder(${orderIdValue},${voidedOrder})">↶ ${restoreLabel}</button>` : "",
                `<button type="button" role="menuitem" onclick="closeOrderDetailsMenu();printCurrentOrder()">🖨️ Print bill</button>`
            ].filter(Boolean);
            const editButton = document.getElementById("orderDetailsEditButton");
            if (editButton) {
                editButton.hidden = cancelled;
                editButton.disabled = !canEdit;
                editButton.title = canEdit ? "Edit order" : "You do not have permission to edit this order.";
                editButton.onclick = canEdit ? () => editOpenOrder(orderIdValue) : null;
            }
            const moreMenu = document.getElementById("orderDetailsMoreMenu");
            if (moreMenu) moreMenu.innerHTML = menuItems.join("");
            if (toolbar) toolbar.hidden = false;
            renderQrOrderWorkflow(order);
            const canCheckout = !closed && !cancelled && canTakePayment && hasPermission("payments", "create") && hasPermission("new_order", "view");
            const checkoutTitle = !hasPermission("payments", "create") || !hasPermission("new_order", "view")
                ? "Checkout access is required to complete this order."
                : isQrOrder && status !== "ready"
                    ? "Accept this QR order and mark it ready before checkout."
                    : "Checkout";
            const billTotal = document.getElementById("ordersSelectedBillTotal");
            if (billTotal) {
                billTotal.innerHTML = `<button type="button" class="orders-bill-preview-btn" onclick="viewOrderBill(${orderIdValue})" title="Open bill preview">Bill</button><div><small>Bill summary</small><strong>Bill Amount</strong></div><strong>${money(order.total)}</strong>`;
                billTotal.hidden = false;
            }
            actions.innerHTML = `
                <button type="button" class="order-detail-print-btn" onclick="printCurrentOrder()"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 8V3h10v5M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2M7 14h10v7H7z"/></svg><small>Print bill</small></button>
                <button type="button" class="order-detail-discount-btn" onclick="openMyOrdersDiscount(${orderIdValue})"${canEdit && hasPermission("new_order", "view") ? "" : " disabled"}><span aria-hidden="true">%</span><small>Discount</small></button>
                ${!closed && !cancelled ? `<button type="button" class="order-detail-checkout-btn" onclick="${isQrOrder ? `checkoutQrOrder(${orderIdValue})` : `payOpenOrder(${orderIdValue})`}"${canCheckout ? "" : ` disabled title="${esc(checkoutTitle)}"`}>Checkout <span aria-hidden="true">→</span></button>` : ""}
            `;
            actions.hidden = false;
        }
        if (window.__myOrdersDetailMode === "kot" && Number(window.__myOrdersKotOrderId) === Number(order.id)) {
            await showMyOrdersKOTView(order.id);
        } else {
            window.__myOrdersKotRequestToken = (window.__myOrdersKotRequestToken || 0) + 1;
            setMyOrdersDetailMode("info", order.id);
        }
        document.querySelectorAll(".order-list-card").forEach(card => card.classList.toggle("selected", Number(card.dataset.orderId) === Number(order.id)));


    } catch (error) {

        alert(error.message);

    }

}


function closeOrderDetails() {
    closeOrderDetailsMenu();
    const qrWorkflow = document.getElementById("qrOrderWorkflow");
    if (qrWorkflow) { qrWorkflow.hidden = true; qrWorkflow.innerHTML = ""; }
    window.__myOrdersKotRequestToken = (window.__myOrdersKotRequestToken || 0) + 1;
    setMyOrdersDetailMode("info", null);
    const inlineKot = document.getElementById("ordersInlineKot");
    if (inlineKot) inlineKot.innerHTML = "";
    window.selectedOrderId = null;
    const title = document.getElementById("orderDetailsPanelTitle");
    const hint = document.getElementById("orderDetailsPanelHint");
    const empty = document.getElementById("orderDetailsEmpty");
    const content = document.getElementById("orderDetailsContent");
    const actions = document.getElementById("orderDetailsActions");
    const toolbar = document.getElementById("orderDetailsToolbar");
    if (title) title.textContent = "Select an order";
    if (hint) hint.textContent = "Choose an order from the list to see its items and bill.";
    if (empty) empty.hidden = false;
    if (content) { content.hidden = true; content.innerHTML = ""; }
    if (actions) { actions.hidden = true; actions.innerHTML = ""; }
    const billTotal = document.getElementById("ordersSelectedBillTotal");
    if (billTotal) { billTotal.hidden = true; billTotal.innerHTML = ""; }
    document.getElementById("ordersInfoToggle")?.setAttribute("aria-expanded", "false");
    if (toolbar) toolbar.hidden = true;
    document.querySelectorAll(".order-list-card.selected").forEach(card => card.classList.remove("selected"));
}


let pendingCancellationOrderId = null;
let pendingCancellationAction = "cancel";
let pendingItemCancellationResolver = null;
function requestItemCancellationReason(item) {
    return new Promise(resolve => {
        const order = currentOpenOrderData?.order || {};
        const reasons = normalizeCancellationReasons(appSettings.cancellationReasons || DEFAULT_CANCELLATION_REASONS);
        const select = document.getElementById("cancelItemReason");
        if (select) select.innerHTML = reasons.map(reason => `<option value="${esc(reason)}">${esc(reason)}</option>`).join("");
        const closed = String(order.status || "").toLowerCase() === "completed";
        const orderLabel = order.order_number || (currentOpenOrderId ? `#${currentOpenOrderId}` : "this order");
        const description = document.getElementById("cancelItemDialogDescription");
        if (description) description.textContent = `Remove one ${item.name || "item"} from ${closed ? "closed bill" : "open order"} ${orderLabel}? Choose a reason to record this cancellation.`;
        const error = document.getElementById("cancelItemDialogError");
        if (error) {
            error.textContent = reasons.length ? "" : "Add a cancellation reason in Settings before removing items.";
            error.hidden = reasons.length > 0;
        }
        const confirmButton = document.getElementById("confirmCancelItemButton");
        if (confirmButton) confirmButton.disabled = reasons.length === 0;
        pendingItemCancellationResolver = resolve;
        document.getElementById("cancelItemModal").style.display = "flex";
    });
}

function finishItemCancellationReason(reason = "") {
    const modal = document.getElementById("cancelItemModal");
    if (modal) modal.style.display = "none";
    const resolve = pendingItemCancellationResolver;
    pendingItemCancellationResolver = null;
    if (resolve) resolve(reason);
}

function closeCancelItemDialog() {
    finishItemCancellationReason("");
}

function confirmCancelItem() {
    const reason = document.getElementById("cancelItemReason")?.value || "";
    const error = document.getElementById("cancelItemDialogError");
    if (!reason) {
        if (error) { error.textContent = "Choose a cancellation reason before removing the item."; error.hidden = false; }
        return;
    }
    finishItemCancellationReason(reason);
}

function cancelOrder(orderId) {
    const order = currentOrders.find(entry => Number(entry.id) === Number(orderId));
    const closed = String(order?.status || "").toLowerCase() === "completed";
    if (closed && !hasPermission("orders", "cancel_closed")) return alert("You do not have permission to void a closed order.");
    if (!closed && !hasPermission("orders", "edit_open") && !hasPermission("orders", "edit")) return alert("You do not have permission to cancel this open order.");
    pendingCancellationOrderId = Number(orderId);
    pendingCancellationAction = closed ? "void" : "cancel";
    const reasons = normalizeCancellationReasons(appSettings.cancellationReasons || DEFAULT_CANCELLATION_REASONS);
    const reasonSelect = document.getElementById("cancelOrderReason");
    if (reasonSelect) reasonSelect.innerHTML = reasons.map(reason => `<option value="${esc(reason)}">${esc(reason)}</option>`).join("");
    const description = document.getElementById("cancelOrderDialogDescription");
    if (description) description.textContent = `${closed ? "Void closed order" : "Cancel open order"} ${order?.order_number || `#${orderId}`}? This action cannot be undone.`;
    const paymentNotice = document.getElementById("cancelOrderPaymentNotice");
    if (paymentNotice) paymentNotice.hidden = !closed;
    const eyebrow = document.getElementById("cancelOrderDialogEyebrow");
    if (eyebrow) eyebrow.textContent = closed ? "CLOSED BILL VOID" : "ORDER CANCELLATION";
    const title = document.getElementById("cancelOrderDialogTitle");
    if (title) title.textContent = closed ? "Void order" : "Cancel order";
    const reasonLabel = document.getElementById("cancelOrderReasonLabel");
    if (reasonLabel) reasonLabel.textContent = closed ? "Void reason" : "Cancellation reason";
    const error = document.getElementById("cancelOrderDialogError");
    if (error) { error.hidden = true; error.textContent = ""; }
    const confirmButton = document.getElementById("confirmCancelOrderButton");
    if (confirmButton) { confirmButton.disabled = !reasons.length; confirmButton.textContent = closed ? "Void order" : "Cancel order"; }
    if (!reasons.length && error) { error.textContent = `Add a ${closed ? "void" : "cancellation"} reason in Settings before proceeding.`; error.hidden = false; }
    document.getElementById("cancelOrderModal").style.display = "flex";
}

function closeCancelOrderDialog() {
    const modal = document.getElementById("cancelOrderModal");
    if (modal) modal.style.display = "none";
    pendingCancellationOrderId = null;
    pendingCancellationAction = "cancel";
}

async function submitCancelOrder() {
    const orderId = Number(pendingCancellationOrderId);
    const isVoidAction = pendingCancellationAction === "void";
    const reason = document.getElementById("cancelOrderReason")?.value || "";
    const errorBox = document.getElementById("cancelOrderDialogError");
    const confirmButton = document.getElementById("confirmCancelOrderButton");
    if (!orderId) return;
    if (!reason) {
        if (errorBox) { errorBox.textContent = `Add a ${pendingCancellationAction === "void" ? "void" : "cancellation"} reason in Settings before proceeding.`; errorBox.hidden = false; }
        return;
    }
    const actionLabel = isVoidAction ? "Void" : "Cancel";
    if (!confirm(`${actionLabel} order ${currentOrders.find(order => Number(order.id) === orderId)?.order_number || `#${orderId}`}?`)) return;
    if (confirmButton) confirmButton.disabled = true;
    if (errorBox) { errorBox.hidden = true; errorBox.textContent = ""; }
    try {
        await api(`/orders/${orderId}/cancel`, { method: "PUT", body: JSON.stringify({ reason }) });
        closeCancelOrderDialog();
        showProfileToast(isVoidAction ? "Order voided and recorded." : "Order cancelled and recorded.");
        const refreshes=[updateOrdersTable(),loadTables()];
        if(hasPermission("dashboard","view"))refreshes.push(updateDashboard());
        if(window.selectedOrderId===orderId)refreshes.push(viewOrder(orderId));
        await Promise.allSettled(refreshes);
    } catch (error) {
        if (errorBox) { errorBox.textContent = error.message || "Could not cancel this order."; errorBox.hidden = false; }
    } finally {
        if (confirmButton) confirmButton.disabled = false;
    }
}

async function restoreCancelledOrder(orderId, isVoided){
    const permission=isVoided?"unvoid_sale":"uncancel_sale";
    if(!isAdminPOSUser())return alert("Only an admin can restore cancelled or voided orders.");
    if(!hasFeaturePermission(permission))return alert("Your admin access profile needs the "+(isVoided?"Unvoid Sale":"Uncancel Sale")+" permission enabled.");
    const order=currentOrders.find(entry=>Number(entry.id)===Number(orderId));
    const orderLabel=order?.order_number||("#"+orderId);
    const action=isVoided?"unvoid":"uncancel";
    if(!confirm(`${isVoided?"Unvoid":"Uncancel"} order ${orderLabel}? Its saved status and kitchen tickets will be restored.`))return;
    try{
        await api(`/orders/${Number(orderId)}`,{method:"PUT",body:JSON.stringify(isVoided?{restoreVoided:true}:{restoreCancelled:true})});
        await updateOrdersTable();
        await loadTables();
        if(hasPermission("dashboard","view"))await updateDashboard();
        if(window.selectedOrderId===Number(orderId))await viewOrder(Number(orderId));
        showProfileToast(isVoided?"Voided order restored.":"Cancelled order restored.");
    }catch(error){alert(error.message||`Could not ${action} this order.`);}
}


// ==========================================
// PRINT CUSTOMER BILL
// ==========================================

async function printCurrentOrder() {
    if (!currentOrderForDetails) return alert("Open an order first.");

    const order = currentOrderForDetails.order || {};
    const sourceItems = currentOrderForDetails.items || [];

    window.currentBillData = {
        orderId: Number(order.id) || null,
        billingSettingsSnapshot: order.billing_settings_snapshot || null,
        isOpenOrder: String(order.status || "").toLowerCase() !== "completed",
        invoiceNumber: order.invoice_number || order.invoiceNumber || order.order_number || "-",
        orderNumber: order.order_number || "-",
        orderType: order.order_type || "-",
        tableNumber: order.table_number || "",
        pax: order.pax || null,
        date: order.created_at ? formatPOSDateTime(order.created_at) : formatPOSDateTime(),
        customerName: order.customer_name || "",
        customerPhone: order.customer_phone || "",
        customerEmail: order.customer_email || "",
        customerGstin: order.customer_gstin || "",
        customerBirthDate: order.customer_birth_date || "",
        customerAddress: order.customer_address || "",
        customerCity: order.customer_city || "",
        customerState: order.customer_state || "",
        items: normalizeOrderBillItems(sourceItems, order).map(function(item) {
            return {
                name: item.item_name || item.name || "-",
                quantity: Number(item.quantity || 0),
                price: Number(item.price || 0),
                options: item.options || [],
                taxRate: Number(item.taxRate ?? item.tax_rate ?? 0),
                taxMode: item.taxMode || item.tax_mode || "exclusive"
            };
        }),
        subtotal: Number(order.subtotal || 0),
        discount: Number(order.discount || 0),
        discountName: order.discount_adjustment_name || order.marketing_deal_name || "",
        serviceCharge: Number(order.service_charge || 0),
        chargeName: order.charge_adjustment_name || "",
        gst: Number(order.gst || 0),
        total: Number(order.total || 0),
        paymentMethod: order.payment_method || "-"
    };

    await window.printThermalBill({ manual: true });
}

function getActiveOrderForTable(tableNumber) {
    const normalize = value => String(value ?? "").normalize("NFKC").trim().toLocaleLowerCase().replace(/\s*-\s*/g, "-").replace(/\s+/g, " ");
    const target = normalize(tableNumber);
    if (!target) return null;
    const sourceOrders = document.getElementById("table-view")?.classList.contains("active-page") ? tableViewOrders : currentOrders;
    const orders = (Array.isArray(sourceOrders) ? sourceOrders : [])
        .filter(order => !["completed", "cancelled"].includes(String(order.status || "").trim().toLowerCase()));
    const byCreatedAt = (a, b) => (Date.parse(b.created_at || "") || 0) - (Date.parse(a.created_at || "") || 0);
    const directMatch = orders
        .filter(order => normalize(order.table_number) === target)
        .sort(byCreatedAt)[0];
    if (directMatch) return directMatch;

    // Older dine-in orders may have saved the table row ID instead of its
    // current display name. Resolve that legacy reference for named tables.
    const table = (restaurantTables || []).find(entry => normalize(entry.table_number) === target);
    if (table && !/^\d+$/.test(target)) {
        return orders
            .filter(order => normalize(order.table_number) === normalize(table.id)
                || Number(order.table_id || order.restaurant_table_id || 0) === Number(table.id))
            .sort(byCreatedAt)[0] || null;
    }
    return null;
}

function selectTableViewTable(tableNumber) {
    if(String(selectedTableViewNumber)!==String(tableNumber||"")){window.__tableViewKotOrderId=null;window.__tableViewKotRequestToken=(window.__tableViewKotRequestToken||0)+1;}
    selectedTableViewNumber = String(tableNumber || "");
    document.querySelectorAll("#billingTablesGrid .billing-table-card").forEach(card => {
        const selected = card.dataset.tableNumber === selectedTableViewNumber;
        card.classList.toggle("selected", selected);
        card.setAttribute("aria-pressed", String(selected));
    });
    const table = (restaurantTables || []).find(entry => String(entry.table_number) === selectedTableViewNumber);
    if (table && String(table.status || "").trim().toLowerCase() === "occupied" && hasPermission("orders", "view") && !getActiveOrderForTable(selectedTableViewNumber)) {
        refreshTableViewOrderData();
        return;
    }
    renderTableViewOrderPanel(selectedTableViewNumber);
}

function adjustTableViewGuestCount(delta) {
    const input = document.getElementById("tableViewGuestCount");
    if (!input) return;
    const minimum = Number(input.min) || 1;
    const maximum = Number(input.max) || 100;
    input.value = String(Math.max(minimum, Math.min(maximum, (Number(input.value) || 1) + Number(delta || 0))));
}

async function startTableViewOrder() {
    const table = (restaurantTables || []).find(entry => String(entry.table_number) === String(selectedTableViewNumber));
    if (!table || String(table.status || "").toLowerCase() !== "available") return showProfileToast("This table is no longer available. Refresh the table list.");
    if (!hasPermission("new_order", "view")) return showProfileToast("You do not have permission to start an order.");
    const guestInput = document.getElementById("tableViewGuestCount");
    const guestCount = Math.floor(Number(guestInput?.value) || 1);
    const maxGuests = Number(table.capacity) || 100;
    if (guestCount < 1 || guestCount > maxGuests) return showProfileToast("Guest count must be between 1 and " + maxGuests + ".");
    const serverName = String(document.getElementById("tableViewServerName")?.value || "SYSTEM").trim().slice(0, 160) || "SYSTEM";
    const button = document.querySelector(".table-view-start-order-btn");
    if (button) { button.disabled = true; button.textContent = "Opening order…"; }
    try {
        if (Number(table.id) > 0) {
            await api("/tables/" + Number(table.id), {
                method: "PUT",
                body: JSON.stringify({ tableNumber: String(table.table_number), capacity: Number(table.capacity) || 4, areaId: table.area_id || "", serverName })
            });
        }
        table.server_name = serverName;
        await selectBillingTable(table.table_number, "Available", guestCount);
    } catch (error) {
        if (button) { button.disabled = false; button.textContent = "＋ Start order"; }
        showProfileToast(error.message || "Could not open this table.");
    }
}

function tableViewIcon(name) {
    const paths = {
        dining: '<path d="M3 10h18v3H3zM6 13v7m12-7v7M8 5h8"/>',
        people: '<circle cx="9" cy="8" r="3"/><path d="M3 20v-2a6 6 0 0 1 12 0v2M16 5a3 3 0 0 1 0 6m2 3a5 5 0 0 1 3 5v1"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        kot: '<rect x="3" y="2" width="18" height="20" rx="2" fill="currentColor"/><path d="M7 8h10M7 12h10M7 16h6" stroke="#fff"/>',
        table: '<path d="M20 9a8 8 0 0 0-14-4L3 8m0-5v5h5M4 15a8 8 0 0 0 14 4l3-3m0 5v-5h-5"/>',
        items: '<path d="M3 8h17m-4-4 4 4-4 4M21 16H4m4-4-4 4 4 4"/>',
        more: '<circle cx="12" cy="5" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="19" r="1.6" fill="currentColor"/>',
        discount: '<path d="m5 19 14-14"/><circle cx="7.5" cy="7.5" r="2.5"/><circle cx="16.5" cy="16.5" r="2.5"/>',
        print: '<path d="M7 8V3h10v5M6 17H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M7 14h10v7H7zM18 11h.01"/>',
        checkout: '<path d="M10 4H5v16h5m4-13 5 5-5 5M8 12h11"/>'
    };
    return `<svg class="table-view-icon" viewBox="0 0 24 24" aria-hidden="true">${paths[name] || ""}</svg>`;
}

function tableViewAge(value) {
    const timestamp = parsePOSDate(value).getTime();
    if (!Number.isFinite(timestamp)) return "";
    const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
    return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}


let tableViewItemEditorState = null;

async function beginTableViewBillingEditor(orderId,mode){
    if(tableViewItemEditorState)return null;
    const fields=[...document.querySelectorAll("#new-order input, #new-order select, #new-order textarea, #billingAdjustmentsDialog input, #billingAdjustmentsDialog select, #billingDiscountReason")].map(node=>({node,value:node.value,checked:node.checked}));
    const snapshot={cart,cartItemCancellationReasons,currentOpenOrderId,currentOpenOrderData,orderType,
        selectedPOSChannelKey,currentBillingPOSModuleKey,currentBillingPax,billingOverrideBaseline,
        billingDiscountSelectionSnapshot,billingDiscountOverridePercent,fields};
    const state={snapshot,orderId:Number(orderId),mode,saving:false};
    tableViewItemEditorState=state;
    const opened=await editOpenOrder(orderId,{stayOnTableView:true});
    if(!opened){restoreTableViewItemEditorDraft();return null;}
    return state;
}

async function openTableViewDiscountEditor(orderId){
    const state=await beginTableViewBillingEditor(orderId,"discount");
    if(!state)return;
    if(!document.getElementById("billingAdjustmentsDialog")){restoreTableViewItemEditorDraft();return;}
    openBillingAdjustmentsDialog();
}

function canCheckoutTableViewDiscountOrder(){
    const order=currentOpenOrderData?.order;
    const status=String(order?.status||"").toLowerCase();
    return hasPermission("payments","create")&&hasPermission("new_order","view")&&
        !["completed","cancelled"].includes(status)&&(!isQrTrackedOrder(order)||status==="ready");
}

async function saveTableViewDiscountEditor(checkout=false){
    const state=tableViewItemEditorState;
    if(!state||state.mode!=="discount"||state.saving)return;
    if(checkout&&!canCheckoutTableViewDiscountOrder())return;
    state.saving=true;
    const save=document.getElementById("billingAdjustmentApplyButton");
    const pay=document.getElementById("billingDiscountCheckoutButton");
    if(save)save.disabled=true;
    if(pay)pay.disabled=true;
    try{
        const result=await saveOpenOrder();
        if(!result?.success)return;
        closeBillingAdjustmentsDialog({keepTableViewDraft:true});
        restoreTableViewItemEditorDraft();
        await renderTableViewOrderPanel(selectedTableViewNumber);
        if(checkout)await payOpenOrder(result.orderId);
    }finally{
        state.saving=false;
        if(save)save.disabled=false;
        if(pay)pay.disabled=false;
    }
}

async function openTableViewItemEditor(orderId) {
    const overlay=document.getElementById("tableViewItemEditor");
    if(!overlay)return;
    const state=await beginTableViewBillingEditor(orderId,"items");
    if(!state)return;
    await loadMenu();
    const title = document.getElementById("tableViewItemEditorTitle");
    if (title) title.textContent = `Edit items · ${document.getElementById("tableNumber")?.value || "Table"}`;
    const search = document.getElementById("tableViewItemSearch");
    if (search) search.value = "";
    const category = document.getElementById("tableViewItemCategory");
    const categories = [...new Set(currentMenu.filter(item => item.available !== false && isMenuItemAvailableOnSaleChannel(item))
        .map(item => String(item.category || "Uncategorized")))].sort((a,b) => a.localeCompare(b));
    if (category) category.innerHTML = '<option value="">All categories</option>' + categories.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
    tableViewItemEditorState.initialCart = JSON.stringify(cart);
    overlay.hidden = false;
    renderTableViewItemEditorMenu();
    renderTableViewItemEditorCart();
    search?.focus();
}

function restoreTableViewItemEditorDraft() {
    const snapshot = tableViewItemEditorState?.snapshot;
    if (!snapshot) return;
    ({ cart, cartItemCancellationReasons, currentOpenOrderId, currentOpenOrderData, orderType,
        selectedPOSChannelKey, currentBillingPOSModuleKey, currentBillingPax,
        billingOverrideBaseline, billingDiscountSelectionSnapshot, billingDiscountOverridePercent } = snapshot);
    renderBillingSaleChannelOptions();
    snapshot.fields.forEach(({ node, value, checked }) => {
        if (node.isConnected) { node.value = value; if (typeof checked === "boolean") node.checked = checked; }
    });
    tableViewItemEditorState = null;
    const overlay = document.getElementById("tableViewItemEditor");
    if (overlay) overlay.hidden = true;
    updateCart();
}

function closeTableViewItemEditor(force = false) {
    const state = tableViewItemEditorState;
    if (!state || state.saving) return;
    if (!force && state.initialCart && JSON.stringify(cart) !== state.initialCart &&
        !confirm("Discard the item changes to this order?")) return;
    restoreTableViewItemEditorDraft();
}

function renderTableViewItemEditorMenu() {
    const grid = document.getElementById("tableViewItemMenu");
    if (!grid || !tableViewItemEditorState) return;
    const query = String(document.getElementById("tableViewItemSearch")?.value || "").trim().toLocaleLowerCase();
    const category = document.getElementById("tableViewItemCategory")?.value || "";
    const items = currentMenu.filter(item => item.available !== false && isMenuItemAvailableOnSaleChannel(item) &&
        (!category || String(item.category || "Uncategorized") === category) &&
        (!query || [item.name, item.sku, item.category].some(value => String(value || "").toLocaleLowerCase().includes(query))));
    grid.innerHTML = items.map(item => {
        const variants = getAvailableMenuVariants(item);
        const unavailable = Array.isArray(item.variants) && item.variants.length > 0 && !variants.length;
        const price = variants.length ? Math.min(...variants.map(variant => resolveMenuPrice(item, variant))) : resolveMenuPrice(item);
        return `<button type="button" class="table-item-editor-card" data-menu-id="${Number(item.id)}"${unavailable ? " disabled" : ""}>
            <span class="table-item-editor-image">${item.image_url || item.imageUrl ? `<img src="${esc(item.image_url || item.imageUrl)}" alt="">` : billingCutleryIcon()}</span>
            <span><strong>${esc(item.name)}</strong><small>${unavailable ? "Unavailable" : (variants.length > 1 ? "From " : "") + money(price)}</small></span>
        </button>`;
    }).join("") || '<p class="table-item-editor-empty">No matching menu items.</p>';
    grid.querySelectorAll("[data-menu-id]").forEach(button => button.addEventListener("click", () => {
        const item = currentMenu.find(entry => Number(entry.id) === Number(button.dataset.menuId));
        if (item) selectBillingMenuItem(item);
    }));
}

function renderTableViewItemEditorCart() {
    if (!tableViewItemEditorState) return;
    const box = document.getElementById("tableViewItemCart");
    const total = document.getElementById("tableViewItemTotal");
    if (!box || !total) return;
    box.innerHTML = cart.map((item, index) => `<div class="table-item-editor-line">
        <div><strong>${esc(item.name)}</strong><small>${money(item.price)} each</small></div>
        <div class="table-item-editor-stepper"><button type="button" onclick="changeCartQuantity(${index},-1)" aria-label="Decrease quantity">−</button><span>${Number(item.quantity)}</span><button type="button" onclick="changeCartQuantity(${index},1)" aria-label="Increase quantity">+</button></div>
    </div>`).join("") || '<p class="table-item-editor-empty">No items on this bill.</p>';
    total.textContent = money(getBillingBreakdown().total);
}

async function saveTableViewItemEditor() {
    const state = tableViewItemEditorState;
    if (!state || state.saving) return;
    const button = document.getElementById("tableViewItemSave");
    state.saving = true;
    if (button) { button.disabled = true; button.textContent = "Saving…"; }
    try {
        const result = await saveOpenOrder();
        if (result?.success) {
            restoreTableViewItemEditorDraft();
            await renderTableViewOrderPanel(selectedTableViewNumber);
        }
    } finally {
        state.saving = false;
        if (button) { button.disabled = false; button.textContent = "Save order"; }
    }
}

function billingCutleryIcon() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3v6a3 3 0 0 0 3 3v9m3-18v6a3 3 0 0 1-3 3M17 21V3c-3 3-4 7-4 11h4"/></svg>';
}

function tableViewCardMarkup(table, order, status, active, areaName) {
    const printed = Boolean(order?.bill_printed_at);
    const visualStatus = printed ? "bill-printed" : status;
    const statusLabel = printed ? "Bill printed" : status === "occupied" ? "Open" : status === "reserved" ? "Reserved" : "Vacant";
    const number = String(table.table_number || "");
    const handlerValue = JSON.stringify(number).replace(/"/g, "&quot;");
    const guests = order ? Number(order.pax || 0) : Number(table.capacity || 0);
    const age = order ? tableViewAge(order.created_at) : "";
    const activity = '<svg class="table-view-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12h4l3-7 4 14 3-7h6"/></svg>';
    return `<button type="button" class="billing-table-card table-view-tile ${esc(visualStatus)} ${active ? "selected" : ""}"
        data-table-number="${esc(number)}" data-area-id="${esc(table.area_id || "")}"
        data-table-status="${esc(status)}" data-bill-printed="${printed}" data-table-search="${esc(number + " " + areaName)}"
        aria-label="${esc(number + ", " + statusLabel)}" aria-pressed="${active}" onclick="selectTableViewTable(${handlerValue})">
        <strong class="table-view-tile-name">${esc(number)}</strong>
        <span class="table-view-tile-bottom">
            <span class="table-view-tile-guests" title="${order ? "Guests" : "Seats"}">${tableViewIcon("people")} ${guests || "—"}</span>
            <span class="table-view-tile-values">${age ? `<small>${activity}${esc(age)}</small>` : ""}${order ? `<strong>${money(order.total)}</strong>` : ""}</span>
        </span>
    </button>`;
}

async function openTableViewOrderEditor(orderId, section) {
    if(section==="discount")return openTableViewDiscountEditor(orderId);
    await editOpenOrder(orderId);
    if (Number(currentOpenOrderId) !== Number(orderId) || !document.getElementById("new-order")?.classList.contains("active-page")) return;
    if (section === "customer") await openBillingCustomerPanel();
    if (section === "discount") openBillingAdjustmentsDialog();
}

function setTableViewFilter(filter) {
    const allowed = ["all", "available", "occupied", "reserved", "bill_printed"];
    tableViewStatusFilter = allowed.includes(String(filter).toLowerCase()) ? String(filter).toLowerCase() : "all";
    document.querySelectorAll("[data-table-view-filter]").forEach(button => {
        const active = button.dataset.tableViewFilter === tableViewStatusFilter;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
    });
    applyTableViewFilter();
}

function setTableViewAreaFilter(areaId) {
    const value = String(areaId || "all");
    tableViewAreaFilter = value === "all" || appSettings.tableAreas.some(area => area.id === value) ? value : "all";
    const select = document.getElementById("tableViewAreaFilters");
    if (select) select.value = tableViewAreaFilter;
    applyTableViewFilter();
}

function applyTableViewFilter(refreshPanel = false) {
    const grid = document.getElementById("billingTablesGrid");
    if (!grid || !document.getElementById("table-view")?.classList.contains("active-page")) return;
    const query = String(document.getElementById("tableViewSearch")?.value || "").trim().toLocaleLowerCase();
    const cards = [...grid.querySelectorAll(".billing-table-card")];
    const visibleCards = cards.filter(card => {
        const matchesStatus = tableViewStatusFilter === "all" ||
            (tableViewStatusFilter === "bill_printed" ? card.dataset.billPrinted === "true" : card.dataset.tableStatus === tableViewStatusFilter);
        return matchesStatus && (tableViewAreaFilter === "all" || card.dataset.areaId === tableViewAreaFilter)
            && String(card.dataset.tableSearch || card.dataset.tableNumber || "").toLocaleLowerCase().includes(query);
    });
    cards.forEach(card => { card.hidden = !visibleCards.includes(card); });
    if (!visibleCards.length) {
        selectedTableViewNumber = "";
        ++tableViewOrderRequestToken;
        const panel = document.getElementById("tableViewOrderPanel");
        if (panel) panel.innerHTML = `<div class="table-view-empty"><strong>No matching tables</strong><p>Clear the search or choose another filter.</p></div>`;
        return;
    }
    const previous = selectedTableViewNumber;
    const next = visibleCards.find(card => card.dataset.tableNumber === previous) || visibleCards[0];
    selectedTableViewNumber = next.dataset.tableNumber || "";
    cards.forEach(card => {
        card.classList.toggle("selected", card === next);
        card.setAttribute("aria-pressed", String(card === next));
    });
    if (refreshPanel || previous !== selectedTableViewNumber) renderTableViewOrderPanel(selectedTableViewNumber);
}

async function refreshTableViewOrderData() {
    const panel = document.getElementById("tableViewOrderPanel");
    if (panel) panel.innerHTML = `<div class="table-view-order-loading"><span class="pos-sync-spinner" aria-hidden="true"></span><span>Refreshing table order…</span></div>`;
    await loadTables();
    if (panel?.querySelector(".table-view-order-loading")) await renderTableViewOrderPanel(selectedTableViewNumber);
}

function updateTableViewFilterCounts() {
    const cards = [...(document.getElementById("billingTablesGrid")?.querySelectorAll(".billing-table-card") || [])];
    setText("tableViewAllCount", cards.length);
    setText("tableViewAvailableCount", cards.filter(card => card.dataset.tableStatus === "available").length);
    setText("tableViewOccupiedCount", cards.filter(card => card.dataset.tableStatus === "occupied").length);
    setText("tableViewReservedCount", cards.filter(card => card.dataset.tableStatus === "reserved").length);
}

async function printTableViewOrder(orderId) {
    try {
        const data = await api(`/orders/${Number(orderId)}`);
        currentOrderForDetails = data;
        await printCurrentOrder();
    } catch (error) {
        alert("Unable to print this order: " + error.message);
    }
}

function closeTableViewOrderMoreMenu() {
    const menu = document.getElementById("tableViewOrderMoreMenu");
    const button = document.getElementById("tableViewOrderMoreButton");
    if (menu) menu.hidden = true;
    if (button) button.setAttribute("aria-expanded", "false");
    if (tableViewOrderMenuDismissListener) {
        document.removeEventListener("click", tableViewOrderMenuDismissListener);
        tableViewOrderMenuDismissListener = null;
    }
}

function toggleTableViewOrderMoreMenu(event, orderId) {
    event?.stopPropagation();
    const menu = document.getElementById("tableViewOrderMoreMenu");
    const button = document.getElementById("tableViewOrderMoreButton");
    if (!menu || !button) return;
    if (!menu.hidden) return closeTableViewOrderMoreMenu();

    const id = Number(orderId);
    const order = currentOrderForDetails?.order || {};
    const status = String(order.status || "").toLowerCase();
    const closed = status === "completed";
    const cancelled = status === "cancelled";
    const isQrOrder = isQrTrackedOrder(order);
    const paymentSummary = currentOrderForDetails?.paymentSummary || {};
    const amountDue = Math.max(0, Number(paymentSummary.amountDue ?? order.amount_due ?? (Number(order.total || 0) - Number(paymentSummary.amountCollected ?? order.amount_collected ?? 0))));
    const canTakePayment = !cancelled && ((closed && amountDue > 0.009) || (!closed && (!isQrOrder || status === "ready")));
    const canEdit = closed
        ? (order.bill_printed_at ? hasPermission("orders", "edit_after_print") || hasPermission("orders", "edit_closed") : hasPermission("orders", "edit_closed"))
        : !cancelled && (hasPermission("orders", "edit_open") || hasPermission("orders", "edit"));
    const canCancel = !cancelled && (closed ? hasPermission("orders", "cancel_closed") : (hasPermission("orders", "edit_open") || hasPermission("orders", "edit")));
    const actions = [
        `<button type="button" role="menuitem" onclick="closeTableViewOrderMoreMenu();viewOrderBill(${id})">View bill</button>`,
        `<button type="button" role="menuitem" onclick="closeTableViewOrderMoreMenu();viewOrderActivity(${id})">Activity</button>`,
        canTakePayment && (!isQrOrder || closed) ? `<button type="button" role="menuitem" onclick="closeTableViewOrderMoreMenu();payOpenOrder(${id})">Take payment</button>` : "",
        canEdit ? `<button type="button" role="menuitem" onclick="closeTableViewOrderMoreMenu();editOpenOrder(${id})">Edit order</button>` : "",
        canCancel ? `<button type="button" role="menuitem" class="danger" onclick="closeTableViewOrderMoreMenu();cancelOrder(${id})">${closed ? "Void order" : "Cancel order"}</button>` : "",
        `<button type="button" role="menuitem" onclick="closeTableViewOrderMoreMenu();printTableViewOrder(${id})">Print bill</button>`
    ].filter(Boolean);
    menu.innerHTML = actions.join("");
    menu.hidden = false;
    button.setAttribute("aria-expanded", "true");
    tableViewOrderMenuDismissListener = clickEvent => {
        if (!clickEvent.target?.closest(".table-view-order-more-wrap")) closeTableViewOrderMoreMenu();
    };
    setTimeout(() => document.addEventListener("click", tableViewOrderMenuDismissListener), 0);
}

function focusTableViewOrderInfo() {
    closeTableViewOrderMoreMenu();
    const content = document.getElementById("tableViewOrderInfoContent");
    if (content) content.scrollTo({ top: 0, behavior: "smooth" });
    document.querySelectorAll(".table-view-order-toolbar .orders-detail-tool").forEach(button => {
        button.classList.toggle("active", button.dataset.tableOrderInfo === "true");
    });
}

async function renderTableViewOrderPanel(tableNumber = selectedTableViewNumber) {
    const panel = document.getElementById("tableViewOrderPanel");
    if (!panel) return;
    closeTableViewOrderMoreMenu();
    const requestToken = ++tableViewOrderRequestToken;
    const table = (restaurantTables || []).find(entry => String(entry.table_number) === String(tableNumber));
    if (!table) {
        panel.innerHTML = `<div class="table-view-empty"><span aria-hidden="true">▦</span><strong>Select a table</strong><p>Its current order and checkout actions will appear here.</p></div>`;
        return;
    }

    const activeOrder = getActiveOrderForTable(table.table_number);
    if (!activeOrder) {
        const tableStatus = String(table.status || "available").trim().toLowerCase();
        const canStart = tableStatus === "available" && hasPermission("new_order", "view");
        const occupiedWithoutAccess = tableStatus === "occupied" && !hasPermission("orders", "view");
        const occupiedMessage = tableViewOrdersLoadError
            ? "The latest order list could not be refreshed. Refresh this table to try again."
            : "This table is marked occupied, but there is no active order to show.";
        if (canStart) {
            let users = [];
            try {
                const response = await api("/access/users");
                users = Array.isArray(response) ? response : Array.isArray(response?.users) ? response.users : [];
            } catch (_) {}
            if (requestToken !== tableViewOrderRequestToken) return;
            const currentServer = String(table.server_name || "SYSTEM").trim() || "SYSTEM";
            const serverNames = [...new Set(["SYSTEM", ...users.filter(user => (user.active === undefined || user.active === true || Number(user.active) === 1) && user.is_blocked !== true && Number(user.is_blocked || 0) !== 1)
                .map(user => String(user.display_name || user.username || "").trim())
                .filter(name => name && name.toLocaleLowerCase() !== "system"), currentServer])];
            const serverOptions = serverNames.map(name => "<option value=\"" + esc(name) + "\"" + (name === currentServer ? " selected" : "") + ">" + esc(name) + "</option>").join("");
            const paxMax = Math.max(1, Math.min(100, Number(table.capacity) || 100));
            panel.innerHTML = "<div class=\"table-view-order-heading\"><div><span class=\"eyebrow\">TABLE</span><h3>" + esc(table.table_number) + "</h3><p>Guest details</p></div><span class=\"table-view-state available\">Available</span></div>" +
                "<div class=\"table-view-vacant-form\"><label for=\"tableViewGuestCount\">Guest count</label><div class=\"table-view-guest-stepper\"><button type=\"button\" onclick=\"adjustTableViewGuestCount(-1)\" aria-label=\"Decrease guest count\">−</button><input id=\"tableViewGuestCount\" type=\"number\" min=\"1\" max=\"" + paxMax + "\" value=\"1\" inputmode=\"numeric\" aria-label=\"Guest count\"><button type=\"button\" onclick=\"adjustTableViewGuestCount(1)\" aria-label=\"Increase guest count\">＋</button></div>" +
                "<label for=\"tableViewServerName\">Server name</label><select id=\"tableViewServerName\">" + serverOptions + "</select><button type=\"button\" class=\"table-view-start-btn table-view-start-order-btn\" onclick=\"startTableViewOrder()\">＋ Start order</button></div>";
            return;
        }
        panel.innerHTML = `<div class="table-view-order-heading"><div><span class="eyebrow">TABLE</span><h3>${esc(table.table_number)}</h3><p>${esc(table.capacity || 0)} seats</p></div><span class="table-view-state ${tableStatus}">${esc(table.status || "Available")}</span></div><div class="table-view-empty table-view-empty-inline"><span aria-hidden="true">${occupiedWithoutAccess ? "🔒" : "🧾"}</span><strong>${occupiedWithoutAccess ? "Order details are restricted" : tableStatus === "occupied" ? "No active order found" : "No open order"}</strong><p>${occupiedWithoutAccess ? "You need order viewing access to see this table’s order." : tableStatus === "occupied" ? occupiedMessage : "Start a dine-in order for this table when your guests are ready."}</p>${canStart ? `<button type="button" class="table-view-start-btn" onclick="selectBillingTable(${JSON.stringify(String(table.table_number)).replace(/"/g, "&quot;")},'Available')">＋ Start order</button>` : tableStatus === "occupied" && hasPermission("orders", "view") ? `<button type="button" class="table-view-start-btn table-view-refresh-order-btn" onclick="refreshTableViewOrderData()">↻ Refresh order</button>` : ""}</div>`;
        return;
    }

    if (!hasPermission("orders", "view")) {
        panel.innerHTML = `<div class="table-view-order-heading"><div><span class="eyebrow">TABLE</span><h3>${esc(table.table_number)}</h3></div><span class="table-view-state occupied">Occupied</span></div><div class="table-view-empty table-view-empty-inline"><span aria-hidden="true">🔒</span><strong>Order details are restricted</strong><p>You need order viewing access to see this table’s order.</p></div>`;
        return;
    }

    panel.innerHTML = `<div class="table-view-order-loading"><span class="pos-sync-spinner" aria-hidden="true"></span><span>Loading order…</span></div>`;
    try {
        const data = await api(`/orders/${Number(activeOrder.id)}`);
        if (requestToken !== tableViewOrderRequestToken) return;
        currentOrderForDetails = data;
        const order = data.order || activeOrder;
        let paymentSummary = data.paymentSummary || null;
        if (!paymentSummary) {
            try { paymentSummary = await api(`/orders/${Number(order.id)}/payment-summary`); } catch (_) { paymentSummary = null; }
        }
        if (requestToken !== tableViewOrderRequestToken) return;
        currentOrderForDetails = { ...data, paymentSummary };
        const items = Array.isArray(data.items) ? data.items : [];
        const amountCollected = Number(paymentSummary?.amountCollected ?? order.amount_collected ?? 0);
        const amountDue = Math.max(0, Number(paymentSummary?.amountDue ?? (Number(order.total || 0) - amountCollected)));
        const status = String(order.status || "Open");
        const normalizedStatus = status.toLowerCase();
        const isQrOrder = isQrTrackedOrder(order);
        const canCheckout = hasPermission("payments", "create") && hasPermission("new_order", "view") && (!isQrOrder || normalizedStatus === "ready");
        const canEditOrder = normalizedStatus === "completed"
            ? (order.bill_printed_at ? hasPermission("orders", "edit_after_print") || hasPermission("orders", "edit_closed") : hasPermission("orders", "edit_closed"))
            : normalizedStatus !== "cancelled" && (hasPermission("orders", "edit_open") || hasPermission("orders", "edit"));
        const orderId = Number(order.id);
        const isClosed = ["completed", "cancelled"].includes(normalizedStatus);
        const canEdit = canEditOrder && hasPermission("new_order", "view");
        const canTransfer = canEdit && !isClosed;
        const checkoutTitle = !hasPermission("payments", "create") || !hasPermission("new_order", "view")
            ? "Checkout access is required to complete this order."
            : isQrOrder && normalizedStatus !== "ready" ? "Accept this QR order and mark it ready before checkout." : "Checkout";
        const itemCount = items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
        const serverName = order.server_name || order.sale_by || order.created_by_name || table.server_name || "";
        const itemRows = items.map(item => {
            const foodType = String(item.food_type || item.veg_type || "").toLowerCase();
            const vegClass = item.is_veg === true || foodType === "veg" || foodType === "vegetarian" ? "veg"
                : item.is_veg === false || foodType === "non-veg" ? "non-veg" : "";
            const options = formatItemOptionNames(item.options);
            return `<div class="table-view-bill-item">
                <span class="table-view-food-mark ${vegClass}" aria-hidden="true"></span>
                <span class="table-view-bill-item-name">${esc(item.item_name || "Item")}${options ? `<small>${esc(options)}</small>` : ""}</span>
                <span class="table-view-bill-qty">QTY : <strong>${String(Number(item.quantity || 0)).padStart(2, "0")}</strong></span>
                <strong class="table-view-bill-price">${money(item.line_total)}</strong>
            </div>`;
        }).join("");
        panel.innerHTML = `
            <div class="table-view-bill-heading">
                <div><div class="table-view-bill-title"><strong>${esc(table.table_number)}</strong><span class="table-view-bill-divider"></span><span>${itemCount} ${itemCount === 1 ? "Item" : "Items"}</span></div>
                <small>Sale By: ${esc(serverName || "—")}</small></div>
                <button type="button" class="table-view-customer-link" onclick="openTableViewOrderEditor(${orderId},'customer')" ${canEdit ? "" : "disabled"}>Add Customer Info</button>
            </div>
            <div class="table-view-bill-tools" aria-label="Table order actions">
                <button type="button" class="table-view-edit-items" onclick="openTableViewItemEditor(${orderId})" ${canEdit ? "" : "disabled"}>Edit Items</button>
                <button id="tableViewKotToggle" type="button" onclick="toggleTableViewKOTView(${orderId})" aria-label="Toggle kitchen tickets" aria-pressed="false">${tableViewIcon("kot")}<small>KOT View</small></button>
                <button type="button" onclick="openTableViewTransferTable(${orderId})" ${canTransfer ? "" : 'disabled title="Open-order edit access is required to transfer this table."'}>${tableViewIcon("table")}<small>Transfer<br>Table</small></button>
                <button type="button" onclick="openTableViewTransferItems(${orderId})" ${(canTransfer && (hasFeaturePermission(order.bill_printed_at ? "transfer_items_after_bill_print" : "transfer_items_before_bill_print") || hasFeaturePermission("transfer_items_before_bill_print") || hasFeaturePermission("transfer_items_after_bill_print"))) ? "" : 'disabled title="Item-transfer access is required."'}>${tableViewIcon("items")}<small>Transfer<br>Items</small></button>
                <div class="orders-detail-more-wrap table-view-order-more-wrap">
                    <button id="tableViewOrderMoreButton" type="button" onclick="toggleTableViewOrderMoreMenu(event,${orderId})" aria-haspopup="menu" aria-expanded="false" aria-label="More order actions">${tableViewIcon("more")}<small>More</small></button>
                    <div id="tableViewOrderMoreMenu" class="orders-detail-more-menu" role="menu" hidden></div>
                </div>
            </div>
            <div id="tableViewQrOrderWorkflow" class="qr-order-workflow" hidden></div>
            <div id="tableViewOrderInfoContent" class="table-view-bill-items">
                ${itemRows || '<div class="table-view-no-items">No items on this order.</div>'}
            </div>
            <div id="tableViewInlineKot" class="orders-inline-kot table-view-inline-kot" hidden></div>
            <div class="table-view-bill-total">
                <button type="button" class="table-view-bill-label" onclick="viewOrderBill(${orderId})" aria-label="Preview bill">Bill</button>
                <div><small>Total number of items</small><strong>Bill Amount</strong></div>
                <div class="table-view-bill-total-value"><small>${String(itemCount).padStart(2, "0")}</small><strong>${money(order.total)}</strong></div>
            </div>
            <div class="table-view-bill-actions">
                <button type="button" onclick="openTableViewOrderEditor(${orderId},'discount')" ${canEdit ? "" : "disabled"}>${tableViewIcon("discount")}<small>Discount</small></button>
                <button type="button" onclick="printTableViewOrder(${orderId})">${tableViewIcon("print")}<small>Print bill</small></button>
                ${!isClosed ? `<button type="button" class="table-view-checkout" onclick="${isQrOrder ? `checkoutQrOrder(${orderId})` : `payOpenOrder(${orderId})`}" ${canCheckout ? "" : `disabled title="${esc(checkoutTitle)}"`}>${tableViewIcon("checkout")}<span>Checkout</span></button>` : ""}
            </div>`;
        renderQrOrderWorkflow(order, "tableViewQrOrderWorkflow", true);
        if(Number(window.__tableViewKotOrderId)===orderId)showTableViewKOTView(orderId);
        else if(window.__tableViewKotOrderId){window.__tableViewKotOrderId=null;window.__tableViewKotRequestToken=(window.__tableViewKotRequestToken||0)+1;}
    } catch (error) {
        if (requestToken === tableViewOrderRequestToken) panel.innerHTML = `<div class="table-view-empty table-view-empty-inline"><span aria-hidden="true">!</span><strong>Couldn’t load this order</strong><p>${esc(error.message || "Refresh the table view and try again.")}</p></div>`;
    }
}

function closeTableViewTransferDialog() {
    document.getElementById("tableViewTransferDialog")?.remove();
}

function tableViewTransferOrderTargets(sourceOrderId) {
    return (restaurantTables || []).map(table => {
        const order = getActiveOrderForTable(table.table_number);
        return { table, order };
    }).filter(entry => entry.order && Number(entry.order.id) !== Number(sourceOrderId)
        && String(entry.order.order_type || "").toLowerCase() === "dine-in"
        && ["open", "pending", "preparing", "ready"].includes(String(entry.order.status || "").toLowerCase()));
}

function openTableViewTransferTable(orderId) {
    const detail = currentOrderForDetails;
    const order = detail?.order;
    if (!order || Number(order.id) !== Number(orderId)) return showProfileToast("Refresh this table before transferring it.");
    const options = (restaurantTables || []).filter(table => String(table.table_number) !== String(order.table_number)
        && String(table.status || "").trim().toLowerCase() === "available"
        && !getActiveOrderForTable(table.table_number)
        && (!Number(table.capacity) || Number(table.capacity) >= Math.max(1, Number(order.pax) || 1)));
    const optionHtml = options.map(table => `<option value="${esc(table.table_number)}">${esc(table.table_number)}${Number(table.capacity) > 0 ? ` · ${Number(table.capacity)} seats` : ""}</option>`).join("");
    document.getElementById("tableViewTransferDialog")?.remove();
    const dialog = document.createElement("div");
    dialog.id = "tableViewTransferDialog";
    dialog.className = "table-view-transfer-overlay";
    dialog.dataset.orderId = String(orderId);
    dialog.dataset.mode = "table";
    dialog.innerHTML = `<section class="table-view-transfer-dialog" role="dialog" aria-modal="true" aria-labelledby="tableViewTransferTitle">
        <header><div><span class="eyebrow">MOVE THE WHOLE ORDER</span><h2 id="tableViewTransferTitle">Transfer table</h2></div><button type="button" class="table-view-transfer-close" onclick="closeTableViewTransferDialog()" aria-label="Close">×</button></header>
        <p class="table-view-transfer-copy">Move <strong>${esc(order.order_number || "this order")}</strong> from <strong>${esc(order.table_number)}</strong> to a vacant table.</p>
        ${options.length ? `<label class="table-view-transfer-field">Destination table<select id="tableViewTransferDestination">${optionHtml}</select></label>` : `<div class="table-view-transfer-empty">There are no vacant tables with enough seats for this order.</div>`}
        <footer><button type="button" class="table-view-transfer-cancel" onclick="closeTableViewTransferDialog()">Cancel</button><button type="button" class="table-view-transfer-submit" onclick="submitTableViewTransfer()" ${options.length ? "" : "disabled"}>Transfer table</button></footer>
    </section>`;
    dialog.addEventListener("click", event => { if (event.target === dialog) closeTableViewTransferDialog(); });
    document.body.appendChild(dialog);
}

function openTableViewTransferItems(orderId) {
    const detail = currentOrderForDetails;
    const order = detail?.order;
    const items = Array.isArray(detail?.items) ? detail.items : [];
    if (!order || Number(order.id) !== Number(orderId)) return showProfileToast("Refresh this table before transferring items.");
    if (items.length < 2) return showProfileToast("At least two item lines are needed so one can stay on this order.");
    const targets = tableViewTransferOrderTargets(orderId);
    const targetOptions = targets.map(({ table, order: targetOrder }) => `<option value="${Number(targetOrder.id)}">${esc(table.table_number)} · ${esc(targetOrder.order_number || "Open order")}</option>`).join("");
    const itemRows = items.map(item => `<label class="table-view-transfer-item"><input type="checkbox" value="${Number(item.id)}"><span>${esc(item.item_name || "Item")}${formatItemOptionNames(item.options) ? `<small>${esc(formatItemOptionNames(item.options))}</small>` : ""}</span><strong>× ${Number(item.quantity) || 0}</strong></label>`).join("");
    document.getElementById("tableViewTransferDialog")?.remove();
    const dialog = document.createElement("div");
    dialog.id = "tableViewTransferDialog";
    dialog.className = "table-view-transfer-overlay";
    dialog.dataset.orderId = String(orderId);
    dialog.dataset.mode = "items";
    dialog.dataset.itemCount = String(items.length);
    dialog.innerHTML = `<section class="table-view-transfer-dialog table-view-transfer-items-dialog" role="dialog" aria-modal="true" aria-labelledby="tableViewTransferTitle">
        <header><div><span class="eyebrow">MOVE SELECTED LINES</span><h2 id="tableViewTransferTitle">Transfer items</h2></div><button type="button" class="table-view-transfer-close" onclick="closeTableViewTransferDialog()" aria-label="Close">×</button></header>
        <label class="table-view-transfer-field">Destination open table<select id="tableViewTransferDestination">${targetOptions}</select></label>
        ${targets.length ? `<div class="table-view-transfer-list" role="group" aria-label="Items to transfer">${itemRows}</div><p class="table-view-transfer-note">Choose complete item lines. Keep at least one line on this order. Existing kitchen tickets move with their items.</p>` : `<div class="table-view-transfer-empty">No other open table orders are available. Open an order on the destination table first.</div>`}
        <footer><button type="button" class="table-view-transfer-cancel" onclick="closeTableViewTransferDialog()">Cancel</button><button type="button" class="table-view-transfer-submit" onclick="submitTableViewTransfer()" ${targets.length ? "" : "disabled"}>Transfer items</button></footer>
    </section>`;
    dialog.addEventListener("click", event => { if (event.target === dialog) closeTableViewTransferDialog(); });
    document.body.appendChild(dialog);
}

async function submitTableViewTransfer() {
    const dialog = document.getElementById("tableViewTransferDialog");
    if (!dialog) return;
    const sourceOrderId = Number(dialog.dataset.orderId);
    const destination = document.getElementById("tableViewTransferDestination");
    const submit = dialog.querySelector(".table-view-transfer-submit");
    if (!sourceOrderId || !destination?.value || !submit || submit.disabled) return;
    const mode = dialog.dataset.mode;
    const body = mode === "table"
        ? { transferTable: true, destinationTableNumber: destination.value }
        : { transferItems: true, destinationOrderId: Number(destination.value), orderItemIds: [...dialog.querySelectorAll(".table-view-transfer-item input:checked")].map(input => Number(input.value)) };
    if (mode === "items" && (!body.orderItemIds.length || body.orderItemIds.length >= Number(dialog.dataset.itemCount || 0))) {
        return showProfileToast("Select one or more lines, and leave at least one line on the current order.");
    }
    submit.disabled = true;
    submit.textContent = "Transferring…";
    try {
        await api(`/orders/${sourceOrderId}`, { method: "PUT", body: JSON.stringify(body) });
        if (mode === "table") selectedTableViewNumber = String(body.destinationTableNumber);
        closeTableViewTransferDialog();
        showProfileToast(mode === "table" ? "Table transferred successfully." : "Items transferred successfully.");
        await refreshTableViewOrderData();
    } catch (error) {
        showProfileToast(error.message || "Transfer failed. Refresh the table and try again.", true);
        submit.disabled = false;
        submit.textContent = mode === "table" ? "Transfer table" : "Transfer items";
    }
}

// ==========================================
// TABLE MANAGEMENT
// ==========================================

async function loadTables() {

    try {

        restaurantTables =
            await api("/tables");

        const tableViewActive = document.getElementById("table-view")?.classList.contains("active-page");
        if (tableViewActive) {
            if (hasPermission("orders", "view")) {
                try { tableViewOrders = await api("/orders?scope=table"); tableViewOrdersLoadError = false; }
                catch (error) { tableViewOrdersLoadError = true; console.warn("Unable to refresh table orders:", error.message); }
            } else {
                tableViewOrders = [];
                tableViewOrdersLoadError = false;
            }
            if (!restaurantTables.some(table => String(table.table_number) === selectedTableViewNumber)) {
                selectedTableViewNumber = restaurantTables.find(table => getActiveOrderForTable(table.table_number))?.table_number || restaurantTables[0]?.table_number || "";
            }
        }


        window.restaurantTables =
            restaurantTables;

        renderTableAreas();


        const orderSelect =
            document.getElementById(
                "tableNumber"
            );


        const reservationSelect =
            document.getElementById(
                "reservationTable"
            );


        [
            orderSelect,
            reservationSelect
        ]
        .forEach(function(select) {
            if (!select || String(select.tagName).toUpperCase() !== "SELECT") return;
            const selected = select.value;
            select.innerHTML = `<option value="">Select Table</option>`;
            restaurantTables.filter(table => table.status === "Available").forEach(function(table) {
                const option = document.createElement("option");
                option.value = table.table_number;
                option.textContent = `${table.table_number} - ${table.capacity} seats`;
                select.appendChild(option);
            });
            if ([...select.options].some(option => option.value === selected)) {
                select.value = selected;
            }
        });

        const grid =
            document.getElementById(
                "tablesGrid"
            );


        if (grid) {

            grid.innerHTML =
                restaurantTables
                    .map(function(table) {

                        return `

                            <article class="table-card">
                                <div class="table-card-header">
                                    <div class="table-card-heading">
                                        <span class="table-card-kicker">${table.is_temporary ? "ADHOC TABLE" : "TABLE"}</span>
                                        <h3>${esc(table.table_number)}</h3>
                                    </div>
                                    <span class="table-status ${String(table.status || "Available").toLowerCase()}">
                                        ${esc(table.status || "Available")}
                                    </span>
                                </div>

                                <div class="table-card-visual">
                                    <div class="table-icon" aria-hidden="true">
                                        <svg viewBox="0 0 32 32" role="img" focusable="false">
                                            <path d="M10 4.75v8.5c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2v-8.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
                                            <path d="M8 14.25h16v4.5c0 1.1-.9 2-2 2H10c-1.1 0-2-.9-2-2v-4.5Z" fill="#e8eef7" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>
                                            <path d="M10 20.75v6m12-6v6M7.5 11.5v3m17-3v3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
                                        </svg>
                                    </div>
                                    <div class="table-capacity">
                                        <span class="table-capacity-label">SEATING</span>
                                        <strong>${esc(table.capacity)}</strong>
                                        <span>seats</span>
                                        ${table.area_name ? `<small class="table-card-area">${esc(table.area_name)}</small>` : ""}
                                    </div>
                                </div>

                                <div class="table-card-actions">
                                    <button type="button" class="table-action-btn table-edit-btn"
                                        onclick="openEditTableModal(${table.id})">
                                        Edit table
                                    </button>
                                    <button type="button" class="table-action-btn table-delete-btn"
                                        aria-label="Delete table ${esc(table.table_number)}"
                                        onclick="deleteTable(${Number(table.id)})">
                                        Delete
                                    </button>
                                </div>
                            </article>

                        `;

                    })
                    .join("") ||
                "<p>No tables found.</p>";

        }



        const billingGrid = document.getElementById("billingTablesGrid");
        if (billingGrid) {
            const billingGridScrollTop = billingGrid.scrollTop;
            billingGrid.innerHTML = restaurantTables.map(function(table) {
                const activeOrder = getActiveOrderForTable(table.table_number);
                const status = activeOrder ? "occupied" : String(table.status || "Available").toLowerCase();
                const areaName = String(table.area_name || appSettings.tableAreas.find(area => area.id === String(table.area_id || ""))?.name || "");
                const active = tableViewActive
                    ? String(selectedTableViewNumber) === String(table.table_number)
                    : document.getElementById("tableNumber")?.value === table.table_number;
                if (tableViewActive) return tableViewCardMarkup(table, activeOrder, status, active, areaName);
                const label = activeOrder ? String(activeOrder.status || "Open") : status === "occupied" ? "Occupied" : status === "reserved" ? "Reserved" : "Available";
                return `
                    <button type="button"
                        class="billing-table-card ${status} ${active ? "selected" : ""}"
                        data-table-number="${esc(table.table_number)}"
                        data-area-id="${esc(table.area_id || "")}"
                        data-table-status="${status}"
                        onclick="${tableViewActive ? `selectTableViewTable(${JSON.stringify(String(table.table_number)).replace(/"/g, '&quot;')})` : `selectBillingTable(${JSON.stringify(String(table.table_number)).replace(/"/g, '&quot;')}, ${JSON.stringify(String(table.status)).replace(/"/g, '&quot;')})`}">
                        <span class="billing-table-number">${esc(table.table_number)}</span>
                        <span class="billing-table-seat">${esc(table.capacity)} seats</span>
                        ${areaName ? `<span class="billing-table-area-label">${esc(areaName)}</span>` : ""}
                        ${table.is_temporary ? `<span class="billing-table-area-label adhoc-table-badge">Adhoc · ${esc(table.server_name || "SYSTEM")}</span>` : ""}
                        <span class="billing-table-status">${esc(label)}</span>
                        ${activeOrder ? `<small class="billing-table-order-ref">${esc(activeOrder.order_number || `Order #${activeOrder.id}`)} · ${money(activeOrder.total)}</small>` : ""}
                    </button>`;
            }).join("") || `<div class="billing-table-empty">No tables configured.</div>`;
            if (tableViewActive && hasPermission("tables", "create")) {
                billingGrid.querySelector(".billing-table-empty")?.remove();
                billingGrid.insertAdjacentHTML("beforeend", '<button type="button" class="table-view-add-tile" onclick="openAdhocTableDrawer()"><span>＋</span><strong>Add Table</strong></button>');
            }
            billingGrid.scrollTop = billingGridScrollTop;
            if (tableViewActive) {
                document.querySelectorAll("[data-table-view-filter]").forEach(button => {
                    const active = button.dataset.tableViewFilter === tableViewStatusFilter;
                    button.classList.toggle("active", active);
                    button.setAttribute("aria-pressed", String(active));
                });
                updateTableViewFilterCounts();
                applyTableViewFilter(true);
            }
        }

        setText(
            "availableTablesCount",
            restaurantTables.filter(
                function(table) {
                    return table.status === "Available";
                }
            ).length
        );


        setText(
            "occupiedTablesCount",
            restaurantTables.filter(
                function(table) {
                    return table.status === "Occupied";
                }
            ).length
        );


        setText(
            "reservedTablesCount",
            restaurantTables.filter(
                function(table) {
                    return table.status === "Reserved";
                }
            ).length
        );


        setText(
            "totalTablesCount",
            restaurantTables.length
        );


    } catch (error) {

        console.error(
            "Tables failed:",
            error
        );

    }

}


async function changeTableStatus(id, status) {

    try {

        await api(
            `/tables/${id}/status`,
            {

                method: "PUT",

                body: JSON.stringify({
                    status
                })

            }
        );


        await loadTables();

        await loadReservations();


    } catch (error) {

        alert(error.message);

    }

}


function openAddTableModal() {

    const number =
        document.getElementById(
            "newTableNumber"
        );


    const capacity =
        document.getElementById(
            "newTableCapacity"
        );


    if (number) {

        number.value = "";

    }


    if (capacity) {

        capacity.value = "4";

    }

    renderTableAreaSelects();
    const area = document.getElementById("newTableArea");
    if (area) area.value = "";


    const modal =
        document.getElementById(
            "addTableModal"
        );


    if (modal) {

        modal.style.display =
            "flex";

    }

}


function closeAddTableModal() {

    const modal =
        document.getElementById(
            "addTableModal"
        );


    if (modal) {

        modal.style.display =
            "none";

    }

}

async function openAdhocTableDrawer() {
    const overlay = document.getElementById("adhocTableOverlay");
    const drawer = document.getElementById("adhocTableDrawer");
    if (!overlay || !drawer) return;
    renderTableAreaSelects();
    const name = document.getElementById("adhocTableName");
    const guests = document.getElementById("adhocGuestCount");
    const area = document.getElementById("adhocTableArea");
    if (name) name.value = "";
    if (guests) guests.value = "1";
    if (area) area.value = "";
    const server = document.getElementById("adhocTableServer");
    if (server) {
        server.innerHTML = '<option value="SYSTEM">SYSTEM</option>';
        try {
            const users = await api("/access/users");
            const staff = (Array.isArray(users) ? users : users.users || []).filter(user => user.active !== false && !user.is_blocked);
            staff.forEach(user => {
                const label = String(user.display_name || user.username || "").trim();
                if (!label || label.toLocaleLowerCase() === "system") return;
                const option = document.createElement("option");
                option.value = label;
                option.textContent = label;
                server.appendChild(option);
            });
        } catch (_) {}
        server.value = "SYSTEM";
    }
    overlay.hidden = false;
    drawer.hidden = false;
    document.body.classList.add("adhoc-table-drawer-open");
    name?.focus();
}

function closeAdhocTableDrawer() {
    const overlay = document.getElementById("adhocTableOverlay");
    const drawer = document.getElementById("adhocTableDrawer");
    if (overlay) overlay.hidden = true;
    if (drawer) drawer.hidden = true;
    document.body.classList.remove("adhoc-table-drawer-open");
}

function adjustAdhocGuestCount(delta) {
    const input = document.getElementById("adhocGuestCount");
    if (!input) return;
    input.value = String(Math.min(100, Math.max(1, (Number(input.value) || 1) + Number(delta || 0))));
}

async function saveAdhocTable() {
    const input = document.getElementById("adhocTableName");
    const enteredName = String(input?.value || "").trim().replace(/^adhoc(?:\s+|$)/i, "");
    const tableName = enteredName ? `Adhoc ${enteredName}` : "";
    const capacity = Number(document.getElementById("adhocGuestCount")?.value);
    const areaId = document.getElementById("adhocTableArea")?.value || "";
    const serverName = document.getElementById("adhocTableServer")?.value || "SYSTEM";
    const button = document.getElementById("adhocTableSaveButton");
    if (!tableName) return alert("Enter a name for this adhoc table.");
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) return alert("Enter a guest count between 1 and 100.");
    if (button) { button.disabled = true; button.textContent = "Saving…"; }
    try {
        await api("/tables", { method: "POST", body: JSON.stringify({ tableNumber: tableName, capacity, areaId, isTemporary: true, serverName }) });
        closeAdhocTableDrawer();
        tableViewStatusFilter = "all";
        tableViewAreaFilter = areaId || "all";
        selectedTableViewNumber = tableName;
        await loadTables();
        selectTableViewTable(tableName);
    } catch (error) {
        alert(error.message || "Could not add the adhoc table.");
    } finally {
        if (button) { button.disabled = false; button.textContent = "Save"; }
    }
}


async function addNewTable() {

    const tableNumber =
        document.getElementById(
            "newTableNumber"
        )?.value.trim();


    const capacity =
        Number(
            document.getElementById(
                "newTableCapacity"
            )?.value
        );


    if (
        !tableNumber ||
        !Number.isFinite(capacity) ||
        capacity < 1
    ) {

        return alert(
            "Enter a valid table number and capacity."
        );

    }


    try {

        await api(
            "/tables",
            {

                method: "POST",

                body: JSON.stringify({

                    tableNumber,
                    capacity,
                    areaId: document.getElementById("newTableArea")?.value || ""

                })

            }
        );


        closeAddTableModal();

        await loadTables();


        alert(
            "Table added successfully! ✅"
        );


    } catch (error) {

        alert(error.message);

    }

}


function openEditTableModal(id) {

    const table =
        restaurantTables.find(
            function(item) {

                return item.id == id;

            }
        );


    if (!table) {

        return alert(
            "Table not found."
        );

    }


    editingTableId =
        table.id;


    document.getElementById(
        "editTableNumber"
    ).value =
        table.table_number;


    document.getElementById(
        "editTableCapacity"
    ).value =
        table.capacity;

    renderTableAreaSelects();
    document.getElementById("editTableArea").value = String(table.area_id || "");


    document.getElementById(
        "editTableModal"
    ).style.display =
        "flex";

}


function closeEditTableModal() {

    document.getElementById(
        "editTableModal"
    ).style.display =
        "none";


    editingTableId =
        null;

}


async function updateTable() {

    if (!editingTableId) {

        return;

    }


    const tableNumber =
        document.getElementById(
            "editTableNumber"
        ).value.trim();


    const capacity =
        Number(
            document.getElementById(
                "editTableCapacity"
            ).value
        );


    if (
        !tableNumber ||
        !Number.isFinite(capacity) ||
        capacity < 1
    ) {

        return alert(
            "Enter valid table details."
        );

    }


    try {

        await api(
            `/tables/${editingTableId}`,
            {

                method: "PUT",

                body: JSON.stringify({

                    tableNumber,
                    capacity,
                    areaId: document.getElementById("editTableArea")?.value || ""

                })

            }
        );


        closeEditTableModal();

        await loadTables();


        alert(
            "Table updated successfully! ✅"
        );


    } catch (error) {

        alert(error.message);

    }

}


async function deleteTable(id) {

    if (
        !confirm(
            `Delete this table?\n\nThis cannot be undone.`
        )
    ) {

        return;

    }


    try {

        await api(
            `/tables/${id}`,
            {
                method: "DELETE"
            }
        );


        await loadTables();


        alert(
            `Table deleted successfully! 🗑️`
        );


    } catch (error) {

        alert(error.message);

    }

}


// ==========================================
// RESERVATIONS
// ==========================================

let reservationAutoRefreshBusy = false;
function startReservationAutoRefresh(){
    if(reservationAutoRefreshTimer)clearInterval(reservationAutoRefreshTimer);
    if(!currentUser)return;
    const syncDueReservations=async()=>{
        if(!currentUser||document.visibilityState!=="visible"||!document.getElementById("reservations")?.classList.contains("active-page")||reservationAutoRefreshBusy)return;
        reservationAutoRefreshBusy=true;
        try{
            await loadTables();
            if(document.getElementById("reservations")?.classList.contains("active-page"))await loadReservations();
        }catch(error){console.warn("Reservation schedule sync failed:",error.message);}
        finally{reservationAutoRefreshBusy=false;}
    };
    syncDueReservations();
    reservationAutoRefreshTimer=setInterval(syncDueReservations,60000);
    if(!window.__reservationAutoRefreshVisibilityListener){
        document.addEventListener("visibilitychange",()=>{
            if(document.visibilityState==="visible"&&currentUser)syncDueReservations();
        });
        window.__reservationAutoRefreshVisibilityListener=true;
    }
}
function stopReservationAutoRefresh(){
    if(reservationAutoRefreshTimer){clearInterval(reservationAutoRefreshTimer);reservationAutoRefreshTimer=null;}
    reservationAutoRefreshBusy=false;
}

async function loadReservations() {

    try {

        currentReservations =
            await api("/reservations");


        const tbody =
            document.getElementById(
                "reservationsTableBody"
            );


        if (!tbody) {

            return;

        }


        tbody.innerHTML = "";


        currentReservations.forEach(
            function(reservation) {

                const active = ["Reserved", "Confirmed", "Arrived"].includes(reservation.status);


                const tr =
                    document.createElement(
                        "tr"
                    );


                tr.innerHTML = `

                    <td>
                        ${reservation.id}
                    </td>

                    <td>
                        ${esc(
                            reservation.customer_name
                        )}
                    </td>

                    <td>
                        ${esc(
                            reservation.phone
                        )}
                    </td>

                    <td>
                        ${esc(
                            reservation.reservation_date
                        )}
                    </td>

                    <td>
                        ${esc(
                            reservation.reservation_time
                        )}
                    </td>

                    <td>
                        ${reservation.guests}
                    </td>

                    <td>
                        ${esc(
                            reservation.table_number || "-"
                        )}
                    </td>

                    <td>
                        ${esc(
                            reservation.status
                        )}
                    </td>

                    <td>

                        ${active ? `
                            ${reservation.status === "Reserved" ? `<button type="button" onclick="updateReservationStatus(${reservation.id}, 'Confirmed')">Confirm</button>` : ""}
                            ${["Reserved", "Confirmed"].includes(reservation.status) ? `<button type="button" onclick="updateReservationStatus(${reservation.id}, 'Arrived')">Arrived</button>` : ""}
                            ${reservation.status === "Arrived" ? `<button type="button" onclick="updateReservationStatus(${reservation.id}, 'Completed')">Complete</button>` : `<button type="button" onclick="updateReservationStatus(${reservation.id}, 'Cancelled')">Cancel</button>`}
                        ` : `<button type="button" onclick="updateReservationStatus(${reservation.id}, 'Reserved')">Reserve</button>`}

                    </td>

                `;


                tbody.appendChild(tr);

            }
        );


    } catch (error) {

        console.error(
            "Reservations failed:",
            error
        );

    }

}


function openReservationForm() {

    const form =
        document.getElementById(
            "reservationForm"
        );


    if (form) form.hidden = !form.hidden;


    loadTables();

}


async function addReservation() {

    const customerName =
        document.getElementById(
            "reservationCustomerName"
        ).value.trim();


    const phone =
        document.getElementById(
            "reservationPhone"
        ).value.trim();


    const reservationDate =
        document.getElementById(
            "reservationDate"
        ).value;


    const reservationTime =
        document.getElementById(
            "reservationTime"
        ).value;


    const guests =
        Number(
            document.getElementById(
                "reservationGuests"
            ).value
        );


    const tableNumber =
        document.getElementById(
            "reservationTable"
        ).value;


    const notes =
        document.getElementById(
            "reservationNotes"
        ).value.trim();


    if (
        !customerName ||
        !phone ||
        !reservationDate ||
        !reservationTime ||
        !guests
    ) {

        return alert(
            "Fill all required reservation fields."
        );

    }


    try {

        await api(
            "/reservations",
            {

                method: "POST",

                body: JSON.stringify({

                    customerName,
                    phone,
                    reservationDate,
                    reservationTime,
                    guests,
                    tableNumber,
                    status: "Reserved",
                    notes

                })

            }
        );


        showProfileToast("Reservation created successfully.", true);


        document.getElementById("reservationForm").hidden = true;


        [
            "reservationCustomerName",
            "reservationPhone",
            "reservationDate",
            "reservationTime",
            "reservationGuests",
            "reservationNotes"
        ]
        .forEach(function(id) {

            const element =
                document.getElementById(id);

            if (element) {

                element.value = "";

            }

        });


        document.getElementById(
            "reservationTable"
        ).value = "";


        await loadTables();

        await loadReservations();


    } catch (error) {

        alert(error.message);

    }

}


async function updateReservationStatus(
    id,
    status
) {

    try {

        await api(
            `/reservations/${id}/status`,
            {

                method: "PUT",

                body: JSON.stringify({
                    status
                })

            }
        );


        await loadReservations();

        await loadTables();


    } catch (error) {

        alert(error.message);

    }

}


// ==========================================
// KOT GROUPS
// ==========================================

let kotGroups=[];
let kotGroupSelectedTargets={categories:new Set(),items:new Set()};
let kotGroupWorkingTargets=null;
let kotGroupTargetType="categories";
let kotDevicePrintStatus={enabled:false,hostActive:false,isThisDeviceHost:false};

function renderCounterKOTPrintSetting(){
    const toggle=document.getElementById("kotDevicePrintEnabled");
    const status=document.getElementById("kotDevicePrintStatus");
    if(toggle){toggle.checked=kotDevicePrintStatus.enabled;toggle.disabled=!hasPermission("kot_groups","edit");}
    if(status){
        status.textContent=!hasPermission("kot_groups","edit")
            ? "You need KOT group edit access to change this setting."
            : !kotDevicePrintStatus.enabled
                ? "Off · tickets print from the device that creates the order."
                : kotDevicePrintStatus.isThisDeviceHost
                    ? "On · this Windows POS is receiving tickets. Keep it open and signed in."
                    : kotDevicePrintStatus.hostActive
                        ? "On · a counter POS is currently receiving tickets."
                        : "On · waiting for a Windows counter POS to come online.";
    }
}

async function loadCounterKOTPrintSetting(){
    try{
        kotDevicePrintStatus=await api("/kot-device-print-settings");
        appSettings.printAllTicketsFromDevice=kotDevicePrintStatus.enabled===true;
    }catch(error){
        console.warn("Counter ticket printing setting unavailable:",error.message);
    }
    renderCounterKOTPrintSetting();
}

async function saveCounterKOTPrintSetting(enabled){
    const toggle=document.getElementById("kotDevicePrintEnabled");
    if(toggle)toggle.disabled=true;
    try{
        kotDevicePrintStatus=await api("/kot-device-print-settings",{method:"PUT",body:JSON.stringify({enabled:Boolean(enabled)})});
        appSettings.printAllTicketsFromDevice=kotDevicePrintStatus.enabled===true;
        try{localStorage.setItem(settingsLocalStorageKey(),JSON.stringify(appSettings));}catch(_){}
        showProfileToast(enabled?"Counter ticket printing is on.":"Counter ticket printing is off.");
    }catch(error){
        if(toggle)toggle.checked=!enabled;
        showProfileToast(error.message||"Could not update counter ticket printing.");
    }finally{renderCounterKOTPrintSetting();}
}

async function loadKOTGroups(){
    try{
        loadCounterKOTPrintSetting();
        kotGroups=await api("/kot-groups");
        const c=document.getElementById("kotGroupsContainer");
        setText("kotGroupCount",kotGroups.length);
        if(!c)return;
        if(!kotGroups.length){c.innerHTML='<div class="kot-groups-empty"><strong>No KOT groups yet</strong><span>Create a group to route menu categories or items to a printer.</span></div>';return;}
        c.innerHTML=kotGroups.map(g=>{
            const categoryCount=Array.isArray(g.category_names)?g.category_names.length:0;
            const itemCount=Array.isArray(g.item_ids)?g.item_ids.length:0;
            return `<article class="kot-group-admin-card"><div class="kot-group-card-heading"><span class="kot-group-card-icon">🧩</span><div><h3>${esc(g.name)}</h3><p>${esc(g.description||g.station||"Kitchen station")}</p></div><span class="access-status ${g.active?'active':'inactive'}">${g.active?'Active':'Inactive'}</span></div><div class="kot-group-card-meta"><span><small>STATION</small><strong>${esc(g.station||"Kitchen")}</strong></span><span><small>ROUTES</small><strong>${categoryCount} categories · ${itemCount} items</strong></span></div><div class="kot-group-card-actions"><button type="button" class="table-action-btn" onclick="editKOTGroup(${Number(g.id)})">Edit group</button><button type="button" class="cancel-btn" onclick="deleteKOTGroup(${Number(g.id)})">Delete</button></div></article>`;
        }).join("");
    }catch(e){const c=document.getElementById("kotGroupsContainer");if(c)c.innerHTML=`<div class="kot-groups-empty">Failed to load KOT groups: ${esc(e.message)}</div>`;}
}

function openKOTGroupModal(group=null){
    document.getElementById("kotGroupModalTitle").textContent=group?"Edit KOT Group":"Add KOT Group";
    document.getElementById("kotGroupId").value=group?.id||"";
    document.getElementById("kotGroupName").value=group?.name||"";
    document.getElementById("kotGroupDescription").value=group?.description||"";
    document.getElementById("kotGroupStation").value=group?.station||"Kitchen";
    document.getElementById("kotGroupSort").value=group?.sort_order??0;
    document.getElementById("kotGroupActive").checked=group?.active!==false;
    showKOTGroupsView("editor");
    populateKOTGroupTargets(group||{}).catch(error=>alert("Unable to load printer and routing choices: "+error.message));
}
function closeKOTGroupModal(){document.getElementById("kotGroupTargetPickerModal")?.style.setProperty("display","none");showKOTGroupsView("groups");}
function editKOTGroup(id){const g=(kotGroups||[]).find(x=>Number(x.id)===Number(id));if(g)openKOTGroupModal(g);}
async function saveKOTGroup(){
    const id=Number(document.getElementById("kotGroupId").value||0);
    const body={name:document.getElementById("kotGroupName").value.trim(),description:document.getElementById("kotGroupDescription").value.trim(),station:document.getElementById("kotGroupStation").value,sortOrder:Number(document.getElementById("kotGroupSort").value||0),active:document.getElementById("kotGroupActive").checked,printerId:Number(document.getElementById("kotGroupPrinter").value||0)||null,categoryNames:[...kotGroupSelectedTargets.categories],itemIds:[...kotGroupSelectedTargets.items].map(Number)};
    if(!body.name)return alert("Enter a KOT group name.");
    try{await api(id?`/kot-groups/${id}`:"/kot-groups",{method:id?"PUT":"POST",body:JSON.stringify(body)});closeKOTGroupModal();await loadKOTGroups();alert(id?"KOT group updated! ✅":"KOT group created! ✅");}catch(e){alert(e.message);}
}
async function deleteKOTGroup(id){
    if(!confirm("Delete this KOT group? Existing KOT history will keep working; menu items will become unassigned."))return;
    try{await api(`/kot-groups/${id}`,{method:"DELETE"});await loadKOTGroups();await loadMenuManagement();alert("KOT group deleted. ✅");}catch(e){alert(e.message);}
}

async function populateKOTGroupTargets(group={}){
    const printerSelect=document.getElementById("kotGroupPrinter");
    const [printers,menu]=await Promise.all([
        api("/kot-groups/printers").catch(()=>[]),
        loadMenuItems().catch(()=>[])
    ]);
    currentMenu=menu||[];
    if(printerSelect)printerSelect.innerHTML='<option value="">Use the regular print dialog</option>'+(printers||[]).map(p=>`<option value="${Number(p.id)}">${esc(p.name)} · ${esc(p.connection_type||"local")}</option>`).join("");
    if(printerSelect)printerSelect.value=group.printer_id?String(group.printer_id):"";
    try{if(!menuCategories.length)await loadMenuCategories();}catch(_){/* current menu still supplies category names */}
    kotGroupSelectedTargets={
        categories:new Set((Array.isArray(group.category_names)?group.category_names:[]).map(String)),
        items:new Set((Array.isArray(group.item_ids)?group.item_ids:[]).map(String))
    };
    renderKOTGroupTargetSummaries();
}

function getKOTGroupTargetOptions(type){
    if(type==="categories"){
        return [...new Set([...(menuCategories||[]).map(category=>String(category.name||"").trim()),...(currentMenu||[]).map(item=>String(item.category||"").trim())].filter(Boolean))]
            .sort((a,b)=>a.localeCompare(b)).map(value=>({value,label:value,detail:"Category"}));
    }
    return (currentMenu||[]).map(item=>({value:String(item.id),label:item.name||"Menu item",detail:item.category||"Uncategorized"}));
}

function renderKOTGroupTargetSummaries(){
    const categories=[...kotGroupSelectedTargets.categories];
    const items=[...kotGroupSelectedTargets.items];
    const categorySummary=document.getElementById("kotGroupCategoriesSummary");
    const itemSummary=document.getElementById("kotGroupItemsSummary");
    if(categorySummary)categorySummary.textContent=categories.length?`${categories.length} categor${categories.length===1?"y":"ies"} selected`:"No categories selected";
    if(itemSummary)itemSummary.textContent=items.length?`${items.length} item${items.length===1?"":"s"} selected`:"No items selected";
    const categoryChips=document.getElementById("kotGroupCategoriesChips");
    const itemChips=document.getElementById("kotGroupItemsChips");
    if(categoryChips)categoryChips.innerHTML=categories.slice(0,4).map(value=>`<span>${esc(value)}</span>`).join("")+(categories.length>4?`<span class="kot-target-more">+${categories.length-4} more</span>`:"");
    if(itemChips)itemChips.innerHTML=items.slice(0,4).map(id=>{const item=currentMenu.find(entry=>String(entry.id)===String(id));return `<span>${esc(item?.name||`Item ${id}`)}</span>`;}).join("")+(items.length>4?`<span class="kot-target-more">+${items.length-4} more</span>`:"");
}

function openKOTGroupTargetPicker(type){
    kotGroupTargetType=type==="items"?"items":"categories";
    kotGroupWorkingTargets=new Set(kotGroupSelectedTargets[kotGroupTargetType]);
    const title=document.getElementById("kotGroupTargetPickerTitle");
    const search=document.getElementById("kotGroupTargetSearch");
    if(title)title.textContent=kotGroupTargetType==="categories"?"Select categories":"Select menu items";
    if(search){search.value="";search.placeholder=kotGroupTargetType==="categories"?"Search categories…":"Search menu items…";}
    renderKOTGroupTargetOptions();
    document.getElementById("kotGroupTargetPickerModal").style.display="flex";
}

function renderKOTGroupTargetOptions(){
    const box=document.getElementById("kotGroupTargetOptions");
    if(!box)return;
    const term=String(document.getElementById("kotGroupTargetSearch")?.value||"").trim().toLowerCase();
    const options=getKOTGroupTargetOptions(kotGroupTargetType).filter(option=>`${option.label} ${option.detail}`.toLowerCase().includes(term));
    box.innerHTML=options.length?options.map(option=>`<label class="kot-target-option"><input type="checkbox" data-target-value="${esc(option.value)}" ${kotGroupWorkingTargets?.has(String(option.value))?"checked":""} onchange="updateKOTGroupTargetSelection(this)"><span class="kot-target-option-copy"><strong>${esc(option.label)}</strong><small>${esc(option.detail)}</small></span></label>`).join(""):'<div class="kot-target-empty">No matching options.</div>';
    const selectAll=document.getElementById("kotGroupTargetSelectAll");
    const visible=[...box.querySelectorAll("input[type=checkbox]")];
    if(selectAll){selectAll.checked=visible.length>0&&visible.every(input=>input.checked);selectAll.indeterminate=visible.some(input=>input.checked)&&!selectAll.checked;selectAll.disabled=!visible.length;}
}

function updateKOTGroupTargetSelection(input){
    if(!kotGroupWorkingTargets||!input)return;
    const value=String(input.dataset.targetValue||"");
    if(input.checked)kotGroupWorkingTargets.add(value);else kotGroupWorkingTargets.delete(value);
    renderKOTGroupTargetOptions();
}

function toggleAllKOTGroupTargets(checked){
    if(!kotGroupWorkingTargets)return;
    const term=String(document.getElementById("kotGroupTargetSearch")?.value||"").trim().toLowerCase();
    const visible=getKOTGroupTargetOptions(kotGroupTargetType).filter(option=>`${option.label} ${option.detail}`.toLowerCase().includes(term));
    visible.forEach(option=>checked?kotGroupWorkingTargets.add(String(option.value)):kotGroupWorkingTargets.delete(String(option.value)));
    renderKOTGroupTargetOptions();
}

function closeKOTGroupTargetPicker(){document.getElementById("kotGroupTargetPickerModal")?.style.setProperty("display","none");kotGroupWorkingTargets=null;}

function confirmKOTGroupTargetPicker(){
    if(kotGroupWorkingTargets)kotGroupSelectedTargets[kotGroupTargetType]=new Set(kotGroupWorkingTargets);
    renderKOTGroupTargetSummaries();
    closeKOTGroupTargetPicker();
}

// ==========================================
// KITCHEN / KOT
// ==========================================

let kotState={tab:"pending",range:"today",from:"",to:"",items:[],nextCursor:null,hasMore:false,loadingMore:false};
const KOT_HISTORY_PAGE_SIZE=50;
let kotAlertTimer=null;
let counterKOTPrintTimer=null;
let counterKOTPrintBusy=false;
let kotAlertInitialized=false;
let knownPendingKOTIds=new Set();
let kotAlertBusy=false;
let kotNotificationCursor=null;
let kotActivityNotificationCursor=null;
let kotHistoryRequestGeneration=0;
let kotAlertAudioContext=null;
let pendingKOTAlertSounds=0;
let pendingQrAlertSounds=0;
let pendingQrServiceAlertSounds=0;
let pendingQrServiceVoiceRequests=[];

function setKOTTab(tab){
    kotState.tab=tab;
    document.querySelectorAll(".kot-tab").forEach(b=>b.classList.remove("active"));
    const tabIds={pending:"kotTabPending",ready:"kotTabReady",completed:"kotTabCompleted",cancelled:"kotTabCancelled"};
    document.getElementById(tabIds[tab]||tabIds.pending)?.classList.add("active");
    renderKOT();
}

function toggleKOTCustomDates(){
    const custom=document.getElementById("kotDateFilter")?.value==="custom";
    ["kotFromDate","kotToDate"].forEach(id=>{
        const el=document.getElementById(id);
        if(el)el.style.display=custom?"inline-block":"none";
    });
}

async function applyKOTFilter(){
    kotState.range=document.getElementById("kotDateFilter")?.value||"today";
    kotState.from=document.getElementById("kotFromDate")?.value||"";
    kotState.to=document.getElementById("kotToDate")?.value||"";
    if(kotState.range==="custom"&&(!kotState.from||!kotState.to))return alert("Select both From and To dates.");
    if(kotState.range==="custom"&&kotState.from>kotState.to)return alert("From date cannot be after To date.");
    await loadKOT(false);
}

function canKitchenReceiveKOTAlerts(){
    return Boolean(appSettings.kotEnabled !== false && currentUser && hasPermission("kitchen","view"));
}

function notifyDesktopIncomingOrder(order, eventKey, eventType){
    const desktop=window.cafePOSDesktop;
    const orderId=Number(order?.id||order?.order_id||order?.orderId||0);
    if(!desktop?.notifyIncomingOrder||!orderId||appSettings.enableNotifications===false)return;
    const orderNumber=String(order?.order_number||order?.orderNumber||"New order");
    const tableNumber=String(order?.table_number||order?.tableNumber||"");
    let amount="";
    if(Number(order?.total)>0){try{amount=money(Number(order.total));}catch(_){amount=String(Number(order.total));}}
    desktop.notifyIncomingOrder({
        orderId,
        businessId:String(currentUser?.business_id||""),
        eventKey:String(eventKey||`order:${orderId}`),
        eventType:eventType==="qr-items-added"?"qr-items-added":"new-order",
        orderNumber,
        tableNumber,
        amount,
        ticketNumber:Number(order?.ticket_number||order?.ticketNumber)||null
    }).then(result=>{
        if(result?.success===false&&result.error)console.warn("Windows order notification unavailable:",result.error);
    }).catch(error=>console.warn("Windows order notification failed:",error.message));
}

let desktopOrderNotificationUnsubscribe=null;
function setupDesktopOrderNotifications(){
    const desktop=window.cafePOSDesktop;
    if(!desktop?.onOrderNotificationClick||desktopOrderNotificationUnsubscribe)return;
    desktopOrderNotificationUnsubscribe=desktop.onOrderNotificationClick(payload=>{
        if(!currentUser)return;
        const notificationBusiness=String(payload?.businessId||"");
        if(notificationBusiness&&notificationBusiness!==String(currentUser.business_id||""))return;
        const orderId=Number(payload?.orderId||0);
        if(!orderId)return;
        if(hasPermission("orders","view")){
            showPage("orders");
            Promise.resolve(updateOrdersTable(true,false)).then(()=>viewOrder(orderId)).catch(error=>console.warn("Could not open the notified order:",error.message));
        }else if(hasPermission("kitchen","view")){
            showPage("kitchen");
            kotState.tab="pending";
            loadKOT(false).catch(error=>console.warn("Could not open the kitchen for this order:",error.message));
        }
    });
    window.addEventListener("beforeunload",()=>{
        desktopOrderNotificationUnsubscribe?.();
        desktopOrderNotificationUnsubscribe=null;
    },{once:true});
}

function ensureKOTAlertAudio(){
    try{
        if(!kotAlertAudioContext) kotAlertAudioContext = new (window.AudioContext || window.webkitAudioContext)();
    }catch(e){ console.warn("KOT alert audio unavailable:",e.message); }
    return kotAlertAudioContext;
}

function primeKOTAlertAudio(){
    // Resume only from a real login/pointer/key gesture, then replay alerts queued while audio was locked.
    flushPendingQrServiceVoices();
    const context=ensureKOTAlertAudio();
    if(!context)return;
    const flush=()=>{
        if(context.state!=="running")return;
        const qrCount=Math.min(3,pendingQrAlertSounds),kotCount=Math.min(3,pendingKOTAlertSounds),serviceCount=Math.min(3,pendingQrServiceAlertSounds),serviceVoices=pendingQrServiceVoiceRequests.splice(0);
        pendingQrAlertSounds=0;pendingKOTAlertSounds=0;pendingQrServiceAlertSounds=0;
        for(let i=0;i<qrCount;i++)emitPOSQrOrderAlertSound();
        for(let i=0;i<kotCount;i++)emitKOTAlertSound();
        for(let i=0;i<serviceCount;i++)emitPOSNotificationBuzzer();
        serviceVoices.forEach(queueQrTableServiceVoice);
    };
    if(context.state==="running"){flush();return;}
    context.resume().then(flush).catch(()=>{});
}

function emitPOSNotificationBuzzer(){
    try{
        const context=ensureKOTAlertAudio();
        if(!context||context.state!=="running")return;
        const now=context.currentTime;
        [
            {offset:0,frequency:220,duration:0.17},
            {offset:0.23,frequency:185,duration:0.18},
            {offset:0.48,frequency:220,duration:0.17}
        ].forEach(pulse=>{
            const osc=context.createOscillator();
            const gain=context.createGain();
            const at=now+pulse.offset;
            osc.type="square";
            osc.frequency.setValueAtTime(pulse.frequency,at);
            osc.frequency.exponentialRampToValueAtTime(pulse.frequency*0.78,at+pulse.duration);
            gain.gain.setValueAtTime(0.0001,at);
            gain.gain.exponentialRampToValueAtTime(0.12,at+0.012);
            gain.gain.setValueAtTime(0.12,at+pulse.duration*0.68);
            gain.gain.exponentialRampToValueAtTime(0.0001,at+pulse.duration);
            osc.connect(gain);
            gain.connect(context.destination);
            osc.start(at);
            osc.stop(at+pulse.duration+0.01);
        });
    }catch(e){ console.warn("POS buzzer alert failed:",e.message); }
}

function emitKOTAlertSound(){
    emitPOSNotificationBuzzer();
}

function playKOTAlertSound(){
    if(!canKitchenReceiveKOTAlerts()||appSettings.enableKOTSound===false)return;
    const context=ensureKOTAlertAudio();
    if(!context||context.state!=="running"){
        pendingKOTAlertSounds=Math.min(3,pendingKOTAlertSounds+1);
        return;
    }
    emitKOTAlertSound();
}

function showKOTArrivalToast(count){
    if(!appSettings.enableNotifications || !count) return;
    let toast=document.getElementById("kotArrivalToast");
    if(!toast){
        toast=document.createElement("div");
        toast.id="kotArrivalToast";
        toast.className="kot-arrival-toast";
        document.body.appendChild(toast);
    }
    toast.innerHTML=`🔔 <strong>${count}</strong> new KOT ${count===1?"has":"have"} arrived`;
    toast.classList.add("show");
    clearTimeout(window.__kotToastTimer);
    window.__kotToastTimer=setTimeout(()=>toast.classList.remove("show"),4500);
}

async function autoPrintQrFollowupTicket(ticket){
    if(appSettings.printAllTicketsFromDevice===true)return;
    const rows=await api(`/kot?orderId=${encodeURIComponent(ticket.orderId)}&print=1`);
    const batch=(rows||[]).filter(item=>Number(item.ticket_number||1)===Number(ticket.ticketNumber));
    // Background polls cannot open browser print dialogs or Bluetooth pickers.
    // Auto-send only when every station has a configured local/network printer.
    if(!batch.length||batch.some(item=>!Number(item.printer_id)||!["local","network"].includes(String(item.printer_connection_type||""))))return;
    await printKOT(ticket.orderId,undefined,ticket.ticketNumber,{auto:true});
}

function inspectNewKOTAlerts(items,incremental=false){
    if(!canKitchenReceiveKOTAlerts()) return;
    // Also watch QR KOT tickets as a backup to the QR activity poll. This keeps
    // kitchen alerts working if activity polling is delayed or temporarily fails.
    const pendingIds=new Set((items||[]).filter(i=>["Pending","Preparing"].includes(i.status)).map(i=>Number(i.id)));
    if(!kotAlertInitialized){
        knownPendingKOTIds=pendingIds;
        kotAlertInitialized=true;
        return;
    }
    const newlyPendingIds=[...pendingIds].filter(id=>!knownPendingKOTIds.has(id));
    if(incremental){
        for(const item of items||[]){
            const id=Number(item.id);
            if(["Pending","Preparing"].includes(item.status))knownPendingKOTIds.add(id);
            else knownPendingKOTIds.delete(id);
        }
    }else{
        knownPendingKOTIds=pendingIds;
    }
    if(newlyPendingIds.length>0){
        const newIds=new Set(newlyPendingIds);
        const newItems=(items||[]).filter(item=>newIds.has(Number(item.id)));
        const regularNewItems=newItems.filter(item=>!isQrTrackedOrder(item));
        if(regularNewItems.length){
            playKOTAlertSound();
            showKOTArrivalToast(regularNewItems.length);
        }
        const newOrderTickets=new Map();
        regularNewItems.forEach(item=>{
            const orderId=Number(item.order_id||0),ticketNumber=Number(item.ticket_number||1);
            if(!orderId)return;
            const key=`${orderId}:${ticketNumber}`;
            if(!newOrderTickets.has(key))newOrderTickets.set(key,item);
        });
        newOrderTickets.forEach(item=>{
            const orderId=Number(item.order_id),ticketNumber=Number(item.ticket_number||1);
            notifyDesktopIncomingOrder(item,ticketNumber>1?`ticket:${orderId}:${ticketNumber}`:`order:${orderId}`);
        });
        const newQrBatches=new Map(newItems.filter(item=>isQrTrackedOrder(item)).map(item=>[`${item.order_id}:${item.ticket_number||1}`,{orderId:Number(item.order_id),ticketNumber:Number(item.ticket_number||1)}]));
        let newlyAlertedQrTickets=0;
        newQrBatches.forEach(ticket=>{if(playQrKitchenAlertOnce(ticket.orderId))newlyAlertedQrTickets++;});
        if(newlyAlertedQrTickets)showKOTArrivalToast(newlyAlertedQrTickets);
        const newQrFollowupBatches=[...newQrBatches.values()].filter(ticket=>ticket.ticketNumber>1);
        if(hasPermission("kitchen","print"))newQrFollowupBatches.forEach(ticket=>Promise.resolve().then(()=>autoPrintQrFollowupTicket(ticket)).catch(error=>console.warn("New QR kitchen ticket print failed:",error)));
        if(newQrBatches.size){
            if(document.getElementById("orders")?.classList.contains("active-page"))Promise.resolve().then(()=>updateOrdersTable(true,false)).catch(()=>{});
            if([...newQrBatches.values()].some(ticket=>ticket.orderId===Number(window.selectedOrderId)))Promise.resolve().then(()=>viewOrder(Number(window.selectedOrderId))).catch(()=>{});
        }
    }
}

let notificationSocket=null;
let notificationSocketConnected=false;
let notificationSocketConnecting=false;
let notificationReconnectTimer=null;
let notificationCatchupTimer=null;
let notificationEventCatchupTimer=null;
let notificationReconnectDelay=1000;
let notificationCatchupBusy=false;
let notificationCatchupQueued=false;
let notificationQueuedChannels=new Set();
let notificationEventChannels=new Set();
let notificationCatchupGeneration=0;
let notificationStreamGeneration=0;
let notificationLastCatchupAt=0;
let notificationLastPrintCheckAt=0;
let notificationVisibilityListenerInstalled=false;
function notificationCursorStorageKey(name){
    const businessId=String(currentUser?.business_id||"0"),deviceId=String(currentDevice?.device_id||"default");
    return `cafe-pos-notification-cursor:${businessId}:${deviceId}:${name}`;
}
function loadNotificationCursor(name){
    try{const raw=localStorage.getItem(notificationCursorStorageKey(name));if(raw===null)return null;const value=Number(raw);return Number.isSafeInteger(value)&&value>=0?value:null;}catch(_){return null;}
}
function saveNotificationCursor(name,value){
    const number=Number(value);if(!Number.isSafeInteger(number)||number<0)return;
    try{localStorage.setItem(notificationCursorStorageKey(name),String(number));}catch(_){}
}
function runNotificationCatchup(force=false,onlyChannels=null){
    if(!currentUser||(document.visibilityState!=="visible"&&!window.cafePOSDesktop))return;
    if(notificationCatchupBusy){if(force){notificationCatchupQueued=true;for(const channel of (Array.isArray(onlyChannels)?onlyChannels:["orders","kitchen","service"]))notificationQueuedChannels.add(channel);}return;}
    const now=Date.now(),interval=notificationSocketConnected?300000:30000;
    if(!force&&now-notificationLastCatchupAt<interval){
        if(window.cafePOSDesktop&&now-notificationLastPrintCheckAt>=30000){notificationLastPrintCheckAt=now;pollCounterKOTPrintJobs();}
        return;
    }
    const channels=[];
    const selectedOnly=Array.isArray(onlyChannels)?new Set(onlyChannels):null;
    if((!selectedOnly||selectedOnly.has("orders"))&&(hasPermission("orders","view")||hasPermission("kitchen","view")))channels.push("orders");
    if((!selectedOnly||selectedOnly.has("kitchen"))&&hasPermission("kitchen","view")&&appSettings.kotEnabled!==false)channels.push("kitchen");
    if((!selectedOnly||selectedOnly.has("service"))&&["qr_service_requests.view","orders.view","tables.view","kitchen.view","new_order.view","dashboard.view"].some(key=>currentUser?.permissions?.[key]===true))channels.push("service");
    if(!channels.length){notificationLastCatchupAt=now;return;}
    notificationCatchupBusy=true;
    const generation=++notificationCatchupGeneration;
    const sessionKey=[authToken,currentUser?.id,currentUser?.business_id,currentDevice?.device_id].map(value=>String(value||"")).join(":");
    if(window.cafePOSDesktop)notificationLastPrintCheckAt=now;
    const params=new URLSearchParams({channels:channels.join(",")});
    const addCursor=(name,value)=>{const cursor=value??loadNotificationCursor(name);if(cursor!==null&&cursor!==undefined)params.set(name,cursor);};
    if(channels.includes("service"))addCursor("serviceAfterId",posQrServiceRequestCursor);
    if(channels.includes("orders")){addCursor("orderAfterId",posQrOrderAlertCursor);addCursor("orderAfterActivityId",posQrOrderActivityCursor);addCursor("newOrderAfterId",posOrderNotificationCursor);}
    if(channels.includes("kitchen")){addCursor("kotAfterId",kotNotificationCursor);addCursor("kotAfterActivityId",kotActivityNotificationCursor);}
    apiWithTimeout("/notifications/catchup?"+params.toString(),15000,{cache:"no-store"}).then(async result=>{
        const currentSessionKey=[authToken,currentUser?.id,currentUser?.business_id,currentDevice?.device_id].map(value=>String(value||"")).join(":");
        if(generation!==notificationCatchupGeneration||sessionKey!==currentSessionKey)return;
        const sessionStillCurrent=()=>generation===notificationCatchupGeneration&&sessionKey===[authToken,currentUser?.id,currentUser?.business_id,currentDevice?.device_id].map(value=>String(value||"")).join(":");
        if(result?.service){await pollQrTableServiceAlerts(true,result.service);if(!sessionStillCurrent())return;}
        if(result?.qrOrders){await pollPOSQrOrderAlerts(true,result.qrOrders);if(!sessionStillCurrent())return;if(result.qrOrders.posOrders)handlePOSOrderNotifications(result.qrOrders.posOrders);}
        if(result?.kot){await pollKOTAlerts(true,result.kot);if(!sessionStillCurrent())return;}
        notificationLastCatchupAt=Date.now();
    }).catch(error=>{
        if(generation===notificationCatchupGeneration&&currentUser)console.warn("Notification catch-up failed:",error.message);
    }).finally(()=>{
        if(generation!==notificationCatchupGeneration)return;
        notificationCatchupBusy=false;
        if(notificationCatchupQueued){const queued=[...notificationQueuedChannels];notificationCatchupQueued=false;notificationQueuedChannels.clear();runNotificationCatchup(true,queued);}
    });
}
function handleRealtimeNotificationMessage(raw){
    let message;try{message=JSON.parse(String(raw||""));}catch(_){return;}
    if(message?.type!=="pos_event"||Number(message.businessId)!==Number(currentUser?.business_id))return;
    const channels=new Set(Array.isArray(message.channels)?message.channels.map(String):[]);
    if(channels.has("service")||channels.has("orders")||channels.has("kitchen")){
        for(const channel of ["service","orders","kitchen"])if(channels.has(channel))notificationEventChannels.add(channel);
        if(notificationEventCatchupTimer)clearTimeout(notificationEventCatchupTimer);
        notificationEventCatchupTimer=setTimeout(()=>{notificationEventCatchupTimer=null;const queued=[...notificationEventChannels];notificationEventChannels.clear();runNotificationCatchup(true,queued);},180);
    }
    if(channels.has("orders")){
        if(hasPermission("orders","view")&&document.getElementById("orders")?.classList.contains("active-page"))updateOrdersTable(true,false);
        if(hasPermission("dashboard","view")&&document.getElementById("dashboard")?.classList.contains("active-page"))updateDashboard();
        if(hasPermission("tables","view")&&document.getElementById("table-view")?.classList.contains("active-page"))loadTables();
    }
    if(channels.has("print")&&window.cafePOSDesktop)pollCounterKOTPrintJobs();
    if(channels.has("reservations")&&document.getElementById("reservations")?.classList.contains("active-page")){loadTables();loadReservations();}
}
function scheduleNotificationReconnect(){
    if(notificationReconnectTimer||!currentUser||(document.visibilityState!=="visible"&&!window.cafePOSDesktop))return;
    const delay=notificationReconnectDelay;notificationReconnectDelay=Math.min(30000,notificationReconnectDelay*2);
    notificationReconnectTimer=setTimeout(()=>{notificationReconnectTimer=null;startRealtimeNotificationStream();},delay);
}
async function startRealtimeNotificationStream(){
    if(!currentUser||notificationSocket||notificationSocketConnecting||(document.visibilityState!=="visible"&&!window.cafePOSDesktop))return;
    if(typeof WebSocket!=="function")return;
    notificationSocketConnecting=true;
    const generation=++notificationStreamGeneration;
    const sessionKey=[authToken,currentUser?.id,currentUser?.business_id,currentDevice?.device_id].map(value=>String(value||"")).join(":");
    try{
        const ticket=await apiWithTimeout("/notifications/stream-ticket",10000,{method:"POST",body:JSON.stringify({})});
        const currentSessionKey=[authToken,currentUser?.id,currentUser?.business_id,currentDevice?.device_id].map(value=>String(value||"")).join(":");
        if(generation!==notificationStreamGeneration)return;
        if(!currentUser||sessionKey!==currentSessionKey){notificationSocketConnecting=false;return;}
        if(!ticket?.url||!ticket?.ticket){notificationSocketConnecting=false;runNotificationCatchup(true);return;}
        const socket=new WebSocket(String(ticket.url),["slash-pos-v1",`ticket.${ticket.ticket}`]);
        notificationSocket=socket;
        socket.onopen=()=>{
            if(notificationSocket!==socket)return;
            notificationSocketConnecting=false;notificationSocketConnected=true;notificationReconnectDelay=1000;
            runNotificationCatchup(true);
        };
        socket.onmessage=event=>{if(notificationSocket===socket)handleRealtimeNotificationMessage(event.data);};
        socket.onerror=()=>{try{socket.close();}catch(_){}};
        socket.onclose=()=>{
            if(notificationSocket!==socket)return;
            notificationSocket=null;
            notificationSocketConnecting=false;notificationSocketConnected=false;
            scheduleNotificationReconnect();
        };
    }catch(error){
        if(generation!==notificationStreamGeneration)return;
        notificationSocketConnecting=false;
        runNotificationCatchup(true);
        if(currentUser&&document.visibilityState==="visible")scheduleNotificationReconnect();
        if(error?.name!=="AbortError")console.warn("Live notification connection failed:",error?.message||"unavailable");
    }
}
function startNotificationCatchupTimer(){
    if(notificationCatchupTimer)return;
    notificationCatchupTimer=setInterval(()=>runNotificationCatchup(false),30000);
}
function stopRealtimeNotificationStream(){
    if(notificationReconnectTimer){clearTimeout(notificationReconnectTimer);notificationReconnectTimer=null;}
    if(notificationEventCatchupTimer){clearTimeout(notificationEventCatchupTimer);notificationEventCatchupTimer=null;}
    if(notificationCatchupTimer){clearInterval(notificationCatchupTimer);notificationCatchupTimer=null;}
    notificationStreamGeneration++;notificationCatchupGeneration++;notificationSocketConnected=false;notificationSocketConnecting=false;notificationCatchupBusy=false;notificationCatchupQueued=false;notificationQueuedChannels.clear();notificationEventChannels.clear();notificationLastCatchupAt=0;
    const socket=notificationSocket;notificationSocket=null;
    if(socket){socket.onclose=null;socket.onerror=null;try{socket.close(1000,"Signed out");}catch(_){}}
}
function handleNotificationVisibilityChange(){
    if(document.visibilityState==="visible"){
        if(currentUser){if(typeof WebSocket==="function")startRealtimeNotificationStream();else runNotificationCatchup(true);}
    }else if(!window.cafePOSDesktop){
        if(notificationReconnectTimer){clearTimeout(notificationReconnectTimer);notificationReconnectTimer=null;}
        const socket=notificationSocket;notificationSocket=null;notificationSocketConnected=false;notificationSocketConnecting=false;
        if(socket){socket.onclose=null;try{socket.close(1000,"Tab hidden");}catch(_){}}
    }
}
function ensureRealtimeNotificationStream(){
    startNotificationCatchupTimer();
    if(!notificationVisibilityListenerInstalled){document.addEventListener("visibilitychange",handleNotificationVisibilityChange);notificationVisibilityListenerInstalled=true;}
    if(typeof WebSocket!=="function"){runNotificationCatchup(true);return;}
    startRealtimeNotificationStream();
}

async function pollKOTAlerts(force=false,suppliedResult=undefined){
    if(appSettings.kotEnabled === false || !currentUser || !hasPermission("kitchen","view") || kotAlertBusy || (notificationSocketConnected&&!force) || (document.visibilityState!=="visible"&&!window.cafePOSDesktop)) return;
    kotAlertBusy=true;
    try{
        const params=new URLSearchParams();
        if(kotNotificationCursor!==null)params.set("afterId",String(kotNotificationCursor));
        if(kotActivityNotificationCursor!==null)params.set("afterActivityId",String(kotActivityNotificationCursor));
        const query=params.toString(),result=suppliedResult===undefined?await apiWithTimeout("/kot/notifications"+(query?"?"+query:""),12000):suppliedResult;
        if(!result)return;
        const items=Array.isArray(result.items)?result.items:[];
        if(result.seeded){
            kotNotificationCursor=Number(result.latestKotId||0);
            kotActivityNotificationCursor=Number(result.latestActivityId||0);
            saveNotificationCursor("kot",kotNotificationCursor);saveNotificationCursor("kot-activity",kotActivityNotificationCursor);
            kotAlertInitialized=true;
            return;
        }
        kotNotificationCursor=Math.max(Number(kotNotificationCursor||0),Number(result.cursorKotId||result.latestKotId||0));
        kotActivityNotificationCursor=Math.max(Number(kotActivityNotificationCursor||0),Number(result.cursorActivityId||result.latestActivityId||0));
        saveNotificationCursor("kot",kotNotificationCursor);saveNotificationCursor("kot-activity",kotActivityNotificationCursor);
        inspectNewKOTAlerts(items,true);
        if(document.getElementById("kitchen")?.classList.contains("active-page") && kotState.range==="today" && items.length){
            const byId=new Map((kotState.items||[]).map(item=>[Number(item.id),item]));
            items.forEach(item=>byId.set(Number(item.id),item));
            kotState.items=[...byId.values()].sort((a,b)=>new Date(b.created_at||0)-new Date(a.created_at||0));
            renderKOT();
        }
    }catch(e){
        console.warn("KOT alert polling failed:",e.message);
    }finally{kotAlertBusy=false;}
}

function startKOTAlertPolling(){
    stopKOTAlertPolling();
    kotAlertBusy=false;kotNotificationCursor=loadNotificationCursor("kot");kotActivityNotificationCursor=loadNotificationCursor("kot-activity");
    if(!currentUser || !hasPermission("kitchen","view")) return;
    // The shared catch-up endpoint loads KOT and the other alert feeds together.
    ensureRealtimeNotificationStream();
}

function stopKOTAlertPolling(){
    if(kotAlertTimer){clearInterval(kotAlertTimer);kotAlertTimer=null;}
}

async function pollCounterKOTPrintJobs(){
    if(counterKOTPrintBusy||!window.cafePOSDesktop||!currentUser||!hasPermission("kitchen","print"))return;
    counterKOTPrintBusy=true;
    try{
        const response=await apiWithTimeout("/kot-print-jobs/claim",10000,{method:"POST",body:JSON.stringify({})});
        const job=response?.job;
        if(!job)return;
        try{
            await printKOT(Number(job.order_id),undefined,Number(job.ticket_number),{quiet:true});
            await api(`/kot-print-jobs/${Number(job.id)}/complete`,{method:"POST",body:JSON.stringify({success:true})});
            showProfileToast(`Kitchen ticket #${Number(job.ticket_number)} sent from the counter POS.`);
        }catch(error){
            try{await api(`/kot-print-jobs/${Number(job.id)}/complete`,{method:"POST",body:JSON.stringify({success:false,error:error.message||"Printer failed"})});}catch(ackError){console.warn("Could not record counter print failure:",ackError.message);}
            showProfileToast(`Counter ticket print failed: ${error.message||"Check the assigned printer."}`);
        }
    }catch(error){
        if(!/permission denied/i.test(error.message||""))console.warn("Counter KOT print poll failed:",error.message);
    }finally{counterKOTPrintBusy=false;}
}

function startCounterKOTPrintAgent(){
    stopCounterKOTPrintAgent();
    if(!window.cafePOSDesktop||!currentUser||!hasPermission("kitchen","print"))return;
    pollCounterKOTPrintJobs();
}

function stopCounterKOTPrintAgent(){
    if(counterKOTPrintTimer){clearInterval(counterKOTPrintTimer);counterKOTPrintTimer=null;}
}

function formatKOTAge(value, now = Date.now()) {
    const time = new Date(value || now).getTime();
    if (!Number.isFinite(time)) return "Time unavailable";
    const seconds = Math.max(0, Math.floor((now - time) / 1000));
    if (seconds < 5) return "Just now";
    if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"} ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
    const days = Math.floor(hours / 24);
    return `${days} day${days === 1 ? "" : "s"} ago`;
}

function renderKOT(){
    const items=Array.isArray(kotState.items)?kotState.items:[],groups={};
    items.forEach(item=>{
        const ticketNumber=Number(item.ticket_number||1),key=`${item.order_id}:${ticketNumber}`;
        if(!groups[key])groups[key]={orderId:item.order_id,orderNumber:item.order_number,orderType:item.order_type,tableNumber:item.table_number,pax:item.pax,orderStatus:item.order_status,ticketNumber,status:item.status,createdAt:item.created_at,orderNote:item.order_notes,items:[]};
        groups[key].items.push(item);
        const ss=groups[key].items.map(i=>i.status);
        groups[key].status=String(groups[key].orderStatus||"").toLowerCase()==="cancelled"?"Cancelled":ss.every(s=>s==="Completed")?"Completed":ss.some(s=>s==="Ready")?"Ready":ss.some(s=>s==="Preparing")?"Preparing":"Pending";
    });
    const all=Object.values(groups),pending=all.filter(o=>o.status==="Pending"||o.status==="Preparing"),ready=all.filter(o=>o.status==="Ready"),completed=all.filter(o=>o.status==="Completed"),cancelled=all.filter(o=>o.status==="Cancelled");
    setText("kotCountPending",pending.length);setText("kotCountReady",ready.length);setText("kotCountCompleted",completed.length);setText("kotCountCancelled",cancelled.length);
    const selected=kotState.tab==="pending"?pending:kotState.tab==="ready"?ready:kotState.tab==="cancelled"?cancelled:completed,container=document.getElementById("kotContainer");
    if(!container)return;
    container.innerHTML="";
    if(!selected.length){container.innerHTML=`<div class="dashboard-box"><p>No KOTs in this tab among the tickets loaded so far.</p></div>`;}
    selected.forEach(order=>{
        let next=order.status==="Pending"?"Preparing":order.status==="Preparing"?"Ready":order.status==="Ready"?"Completed":null;
        const card=document.createElement("div");
        card.className="kot-card"+(order.status==="Cancelled"?" kot-card-cancelled":"");
        const byGroup={};
        (order.items||[]).forEach(item=>{const key=item.kot_group_id?String(item.kot_group_id):"none";if(!byGroup[key])byGroup[key]={name:item.kot_group_name||"Unassigned",station:item.kot_group_station||"Kitchen",items:[]};byGroup[key].items.push(item);});
        const groupedHtml=Object.values(byGroup).map(g=>`<div class="kot-group-block"><div class="kot-group-heading"><strong>${esc(g.name)}</strong><span>${esc(g.station)}</span></div>${g.items.map(item=>{const options=formatItemOptionNames(item.options),quantity=Number(item.quantity||0),cancelled=Number(item.cancelled_quantity||0),fullyCancelled=quantity<=0&&cancelled>0;return `<div class="kot-item ${fullyCancelled?"kot-item-cancelled":""}"><span class="kot-item-copy">${fullyCancelled?`<del>${esc(item.item_name)}</del>`:esc(item.item_name)}${options?`<small class="kot-item-options">${esc(options)}</small>`:""}</span><strong>${cancelled?`<del>(${cancelled})</del> `:""}${quantity>0?`× ${quantity}`:cancelled?"0":"× 0"}</strong></div>`;}).join("")}</div>`).join("");
        const actions=order.status==="Cancelled"?'<span class="kot-cancelled-label">✕ Cancelled order · items are crossed out</span>':(appSettings.kotEnabled===false)?'<span class="access-muted">KOT workflow disabled in Settings</span>':(next?`<button class="big-btn" onclick="updateKOTOrder(${order.orderId}, '${next}', ${order.ticketNumber})">${next==="Preparing"?"👨‍🍳 Start Preparing":next==="Ready"?"✅ Mark Ready":"✅ Complete"}</button>`:`<span>✅ Completed</span>`);
        const receivedAt=order.createdAt?formatPOSTime(order.createdAt):"";
        card.innerHTML=`<div class="kot-header"><strong>${esc(order.orderNumber)} · Ticket #${order.ticketNumber}</strong><span>${esc(order.orderType)}</span></div><div class="kot-table">Table: ${esc(order.tableNumber||"-")}${Number(order.pax)>0?` · ${Number(order.pax)} PAX`:""}</div><div class="kot-age-label" title="Ticket arrival time">Received ${esc(formatKOTAge(order.createdAt))}${receivedAt?` · ${esc(receivedAt)}`:""}</div><div class="kot-items">${groupedHtml}</div><div class="kot-status">Status: <strong>${esc(order.status)}</strong></div><div class="kot-actions">${actions}${appSettings.kotEnabled!==false?`<button class="big-btn" onclick="printKOT(${order.orderId},undefined,${order.ticketNumber})">🖨️ Print Ticket #${order.ticketNumber}</button>`:""}</div>`;
        const orderNote=String(order.orderNote||"").trim();
        if(orderNote){const note=document.createElement("div");note.className="kot-order-note";note.innerHTML="<strong>Order note:</strong> "+esc(orderNote);card.insertBefore(note,card.querySelector(".kot-items"));}
        container.appendChild(card);
    });
    const paging=document.createElement("div");
    paging.className="kot-pagination";
    const hint=document.createElement("p");
    hint.className="access-muted kot-pagination-hint";
    hint.textContent=`Showing ${all.length} loaded tickets. Counts above include loaded tickets only.`;
    paging.appendChild(hint);
    if(kotState.hasMore){
        const button=document.createElement("button");
        button.type="button";button.className="big-btn";button.disabled=kotState.loadingMore;
        button.textContent=kotState.loadingMore?"Loading older tickets…":"Load older tickets";
        button.addEventListener("click",loadOlderKOT);
        paging.appendChild(button);
    }
    container.appendChild(paging);
}

async function loadKOT(isPoll=false,{append=false}={}){
    if(appSettings.kotEnabled === false) return;
    if(append&&(!kotState.hasMore||kotState.loadingMore))return;
    const requestGeneration=append?kotHistoryRequestGeneration:++kotHistoryRequestGeneration;
    if(append){kotState.loadingMore=true;renderKOT();}
    else{kotState.loadingMore=false;kotState.nextCursor=null;kotState.hasMore=false;}
    try{
        const p=new URLSearchParams();
        p.set("range",kotState.range||"today");
        if(kotState.range==="custom"){p.set("from",kotState.from);p.set("to",kotState.to);}
        p.set("limit",String(KOT_HISTORY_PAGE_SIZE));
        if(append&&kotState.nextCursor){
            p.set("beforeCreatedAt",String(kotState.nextCursor.createdAt||""));
            p.set("beforeId",String(kotState.nextCursor.id||""));
        }
        const result=await api("/kot?"+p.toString());
        if(requestGeneration!==kotHistoryRequestGeneration)return;
        const legacyArrayResponse=Array.isArray(result);
        const items=legacyArrayResponse?result:(Array.isArray(result?.items)?result.items:[]);
        if(isPoll) inspectNewKOTAlerts(items);
        if(append){
            const byId=new Map((kotState.items||[]).map(item=>[Number(item.id),item]));
            items.forEach(item=>byId.set(Number(item.id),item));
            kotState.items=[...byId.values()];
        }else kotState.items=items;
        kotState.hasMore=!legacyArrayResponse&&result?.hasMore===true;
        kotState.nextCursor=legacyArrayResponse?null:(result?.nextCursor||null);
        renderKOT();
    }catch(e){
        console.error("Load KOT failed:",e);
        if(requestGeneration===kotHistoryRequestGeneration&&!append){
            const c=document.getElementById("kotContainer");
            if(c)c.innerHTML=`<p>Failed to load KOT: ${esc(e.message)}</p>`;
        }
    }finally{if(append&&requestGeneration===kotHistoryRequestGeneration){kotState.loadingMore=false;renderKOT();}}
}

async function loadOlderKOT(){
    await loadKOT(false,{append:true});
}

async function updateKOTOrder(orderId,status,ticketNumber){
    if(appSettings.kotEnabled===false)return alert("KOT / Kitchen workflow is disabled in Settings.");
    try{
        const orderItems=(kotState.items||[]).filter(item=>Number(item.order_id)===Number(orderId)&&(ticketNumber===undefined||Number(item.ticket_number||1)===Number(ticketNumber))&&Number(item.quantity||0)>0&&String(item.status||"").toLowerCase()!=="completed");
        if(!orderItems.length)return alert("KOT not found for the selected date/filter.");
        for(const item of orderItems){
            await api(`/kot/${item.id}`,{method:"PUT",body:JSON.stringify({status})});
        }
        orderItems.forEach(item=>{item.status=status;});
        renderKOT();
        await updateOrdersTable();
        await loadTables();
        await updateDashboard();
    }catch(error){
        console.error("KOT update failed:",error);
        alert(error.message);
    }
}

// ==========================================
// PRINT KOT
// ==========================================

async function printOpenOrder(orderId){
    if(!hasPermission("orders","print_open"))return alert("You do not have permission to print open orders.");
    try{
        const data=await api("/orders/"+Number(orderId));
        const paymentSummary=data.paymentSummary||null;
        const order=data.order||{};
        if(String(order.status||"").toLowerCase()==="completed")return alert("This order is already closed. Use the closed bill print action.");
        const bill={orderId:Number(orderId),billingSettingsSnapshot:order.billing_settings_snapshot||null,isOpenOrder:true,orderNumber:order.order_number,invoiceNumber:"",date:order.created_at?formatPOSDateTime(order.created_at):formatPOSDateTime(),orderType:order.order_type,tableNumber:order.table_number,subtotal:Number(order.subtotal||0),discount:Number(order.discount||0),discountName:order.discount_adjustment_name||order.marketing_deal_name||"",serviceCharge:Number(order.service_charge||0),chargeName:order.charge_adjustment_name||"",gst:Number(order.gst||0),total:Number(order.total||0),paymentMethod:order.payment_method||"Unpaid",amountCollected:Number(paymentSummary?.amountCollected||0),amountDue:Number(paymentSummary?.amountDue??order.total??0),customerName:order.customer_name||"",customerPhone:order.customer_phone||"",customerEmail:order.customer_email||"",cashierName:order.cashier_name||"",items:(data.items||[]).map(item=>({name:item.item_name,price:Number(item.price||0),quantity:Number(item.quantity||0),unit:item.unit||"ea",options:item.options||[],itemDiscountAmount:Number(item.item_discount_amount||0),itemDiscountName:item.item_discount_name||"",taxRate:Number(item.tax_rate||0),taxMode:item.tax_mode||"exclusive"}))};
        window.openBillPreview(bill);
        await window.printThermalBill({ manual: true });
    }catch(error){alert("Unable to print open order: "+error.message);}
}

async function viewOrderBill(orderId){
    try{
        const id=Number(orderId);
        const data=await api("/orders/"+id);
        const order=data.order||{};
        let paymentSummary=data.paymentSummary||null;
        if(!paymentSummary){try{paymentSummary=await api(`/orders/${id}/payment-summary`)}catch(error){console.warn("Could not load bill payment summary:",error.message)}}
        let invoice=data.invoice||null;
        if(!invoice){try{const invoiceData=await api(`/invoices/order/${id}`);invoice=invoiceData.invoice||null}catch(_){}}
        let orderItems=Array.isArray(data.items)?data.items:[];if(!orderItems.length&&Number(currentOrderForDetails?.order?.id)===id)orderItems=currentOrderForDetails.items||[];
        const collected=Number(paymentSummary?.amountCollected??order.amount_collected??0);
        window.openBillPreview({
            orderId:id,
            billingSettingsSnapshot:order.billing_settings_snapshot||null,
            isOpenOrder:!["completed","cancelled"].includes(String(order.status||"").toLowerCase()),
            orderStatus:order.status||"",
            cancellationReason:order.cancellation_reason||"",
            orderNumber:order.order_number||`#${orderId}`,
            invoiceNumber:invoice?.invoice_number||order.invoice_number||"",
            customerCode:order.customer_id?`#${order.customer_id}`:"",
            cashierName:order.cashier_name||"",
            date:order.created_at?formatPOSDateTime(order.created_at):formatPOSDateTime(),
            orderType:order.order_type||"",
            tableNumber:order.table_number||"",
            pax:Number(order.pax||0),
            subtotal:Number(order.subtotal||0),
            discount:Number(order.discount||0),
            discountName:order.discount_adjustment_name||order.marketing_deal_name||"",
            serviceCharge:Number(order.service_charge||0),
            chargeName:order.charge_adjustment_name||"",
            gst:Number(order.gst||0),
            roundingAdjustment:Number(order.rounding_adjustment||0),
            total:Number(order.total||0),
            paymentMethod:order.payment_method||"Unpaid",
            paymentAllocations:Array.isArray(paymentSummary?.allocations)?paymentSummary.allocations:[],
            amountCollected:collected,
            amountDue:Number(paymentSummary?.amountDue??order.amount_due??Math.max(0,Number(order.total||0)-collected)),
            customerName:order.customer_name||"",
            customerPhone:order.customer_phone||"",
            customerEmail:order.customer_email||"",
            customerGstin:order.customer_gstin||"",
            customerBirthDate:order.customer_birth_date||"",
            customerAddress:order.customer_address||"",
            customerCity:order.customer_city||"",
            customerState:order.customer_state||"",
            items:normalizeOrderBillItems(orderItems,order),
            viewMode:"side-panel"
        });
    }catch(error){alert("Unable to view this bill: "+(error.message||"Please try again."));}
}

async function openOrderKOTView(orderId = window.selectedOrderId){
    const id = Number(orderId);
    const modal = document.getElementById("orderKOTViewModal");
    const body = document.getElementById("orderKOTViewBody");
    const title = document.getElementById("orderKOTViewTitle");
    const printAll = document.getElementById("orderKOTPrintAllButton");
    if (!id || !modal || !body) return;
    window.orderKOTViewOrderId = id;
    const order = (currentOrders || []).find(item => Number(item.id) === id);
    if (title) title.textContent = `KOT View · ${order?.order_number || `Order #${id}`}`;
    if (printAll) printAll.disabled = true;
    body.innerHTML = '<p class="access-muted">Loading kitchen tickets…</p>';
    modal.style.display = "flex";
    try {
        const isCancelled = String(order?.status || "").toLowerCase() === "cancelled";
        const isUnacceptedQrOrder = (Boolean(order?.public_tracking_token) || /^QR-/i.test(String(order?.order_number || ""))) && String(order?.status || "").toLowerCase() === "pending";
        let tickets = await api(`/kot?orderId=${encodeURIComponent(id)}`);
        if (!tickets?.length && appSettings.kotEnabled !== false && !isCancelled && !isUnacceptedQrOrder && hasPermission("kitchen", "print")) {
            await api(`/orders/${id}/kot`, { method: "POST" });
            tickets = await api(`/kot?orderId=${encodeURIComponent(id)}`);
        }
        const canPrintKOT = hasPermission("kitchen", "print") && appSettings.kotEnabled !== false;
        if (!tickets?.length) {
            body.innerHTML = isUnacceptedQrOrder
                ? '<div class="order-kot-empty"><span class="orders-kot-grid-icon" aria-hidden="true"><i></i><i></i><i></i><i></i></span><strong>Waiting for order acceptance</strong><p>The kitchen ticket will be created and sent when this QR order is accepted.</p></div>'
                : '<div class="order-kot-empty"><span class="orders-kot-grid-icon" aria-hidden="true"><i></i><i></i><i></i><i></i></span><strong>No KOT tickets for this order</strong><p>Map menu items or categories to a KOT group and assign its printer in Settings → KOT Groups.</p></div>';
        } else {
            const ticketBatches = new Map();
            (tickets || []).forEach(ticket => {
                const ticketNumber = Number(ticket.ticket_number || 1);
                if (!ticketBatches.has(ticketNumber)) ticketBatches.set(ticketNumber, []);
                ticketBatches.get(ticketNumber).push(ticket);
            });
            body.innerHTML = `<div class="order-kot-summary"><strong>${tickets.length} kitchen item${tickets.length === 1 ? "" : "s"}</strong><span>Each add-on batch keeps the same order number and gets its own kitchen ticket.</span></div>` + [...ticketBatches.entries()].map(([ticketNumber, batchTickets]) => {
                const groups = new Map();
                batchTickets.forEach(ticket => {
                    const key = ticket.kot_group_id ? String(ticket.kot_group_id) : "unassigned";
                    if (!groups.has(key)) groups.set(key, []);
                    groups.get(key).push(ticket);
                });
                const cards = [...groups.entries()].map(([key, groupTickets]) => {
                    const first = groupTickets[0];
                    const groupName = first.kot_group_name || "Unassigned";
                    const station = first.kot_group_station || "Kitchen";
                    const printer = first.printer_name || "No printer assigned · uses the print dialog";
                    const items = groupTickets.map(ticket => {
                        const options = formatItemOptionNames(ticket.options);
                        const quantity=Number(ticket.quantity||0),cancelled=Number(ticket.cancelled_quantity||0),fullyCancelled=quantity<=0&&cancelled>0;
                        return `<li class="${fullyCancelled?"order-kot-cancelled":""}"><div><strong>${fullyCancelled?`<del>${esc(ticket.item_name||"Item")}</del>`:esc(ticket.item_name||"Item")}</strong>${options?`<small>${esc(options)}</small>`:""}</div><span>${cancelled?`<del>(${cancelled})</del> `:""}${quantity>0?`× ${quantity}`:cancelled?"0":"× 0"}</span><em>${fullyCancelled?"Cancelled":esc(ticket.status||"Pending")}</em></li>`;
                    }).join("");
                    const groupArgument = key === "unassigned" ? "'unassigned'" : String(Number(key));
                    return `<article class="order-kot-group-card"><header><div><strong>${esc(groupName)}</strong><small>${esc(station)}</small></div><span class="order-kot-item-count">${groupTickets.length} item${groupTickets.length === 1 ? "" : "s"}</span></header><div class="order-kot-printer"><span>Assigned printer</span><strong>${esc(printer)}</strong></div><ul>${items}</ul>${canPrintKOT ? `<button type="button" class="table-action-btn" onclick="reprintKOTGroup(${id},${groupArgument},${ticketNumber})">🖨️ Print / Reprint this group</button>` : ""}</article>`;
                }).join("");
                const ticketAge = formatKOTAge(batchTickets[0]?.created_at);
                return `<section class="order-kot-ticket-batch"><h3>Kitchen ticket #${ticketNumber} · ${esc(order?.order_number || `Order #${id}`)}</h3><p class="order-kot-received-time">Received ${esc(ticketAge)} · ${esc(batchTickets[0]?.created_at ? formatPOSDateTime(batchTickets[0].created_at) : "Time unavailable")}</p>${cards}</section>`;
            }).join("");
        }
        const orderNote=String(tickets?.[0]?.order_notes||"").trim();
        if(orderNote){body.querySelectorAll(".order-kot-ticket-batch").forEach(section=>{const note=document.createElement("p");note.className="kot-order-note";note.innerHTML="<strong>Order note:</strong> "+esc(orderNote);const received=section.querySelector(".order-kot-received-time");if(received)section.insertBefore(note,received);else section.appendChild(note);});}
        if (printAll) printAll.disabled = !tickets?.length || !canPrintKOT;
    } catch (error) {
        body.innerHTML = `<p class="order-kot-error">Unable to load KOT tickets: ${esc(error.message || "Please try again.")}</p>`;
    }
}

function closeOrderKOTView(){
    const modal = document.getElementById("orderKOTViewModal");
    if (modal) modal.style.display = "none";
}

async function printAllOrderKOT(orderId){
    const id=Number(orderId);
    if(!Number.isSafeInteger(id)||id<=0)return;
    const button=document.getElementById("orderKOTPrintAllButton");
    if(button)button.disabled=true;
    try{
        await printBillingKOTForOrder(id);
        if(document.getElementById("orderKOTViewModal")?.style.display==="flex")await openOrderKOTView(id);
    }finally{
        if(button)button.disabled=false;
    }
}

async function reprintKOTGroup(orderId, groupId, ticketNumber){
    await printKOT(orderId, groupId, ticketNumber);
}

async function printKOT(orderId, onlyGroupId, ticketNumber, options={}){
    if(options.auto){
        if(appSettings.printAllTicketsFromDevice===true)return {success:true,queued:true};
        try{
            const printMode=await api("/kot-printing-mode");
            appSettings.printAllTicketsFromDevice=printMode.printAllTicketsFromDevice===true;
            if(appSettings.printAllTicketsFromDevice)return {success:true,queued:true};
        }catch(_){/* If the optional print-routing endpoint is unavailable, keep existing local printing. */}
    }
    let usedPrintWindow=false;
    try{
        let tickets=await api(`/kot?orderId=${encodeURIComponent(Number(orderId))}&print=1`);
        if (ticketNumber !== undefined) tickets = tickets.filter(ticket => Number(ticket.ticket_number || 1) === Number(ticketNumber));
        if (onlyGroupId !== undefined) {
            tickets = tickets.filter(ticket => onlyGroupId === "unassigned"
                ? !Number(ticket.kot_group_id)
                : Number(ticket.kot_group_id) === Number(onlyGroupId));
        }
        if(!tickets.length){if(options.quiet||options.auto)throw new Error("No KOT ticket was found for this print job.");alert("KOT not found.");return {success:false};}
        const buckets=new Map();
        tickets.forEach(ticket=>{const key=ticket.kot_group_id?String(ticket.kot_group_id):"unassigned";if(!buckets.has(key))buckets.set(key,[]);buckets.get(key).push(ticket);});
        for(const [groupId,groupTickets] of buckets){
            const first=groupTickets[0];
            const ticketTime = parsePOSDate(first.created_at || Date.now());
            const kotHeading = "KITCHEN ORDER TICKET";
            const printerLineWidth = Number(appSettings.paperWidth) <= 58 ? 32 : 48;
            const centeredKotHeading = " ".repeat(Math.max(0, Math.floor((printerLineWidth - kotHeading.length) / 2))) + kotHeading;
            const receipt=[centeredKotHeading,`Ticket: #${Number(first.ticket_number||1)}`,`Type: ${first.order_type||"-"}`,`Received: ${formatKOTAge(ticketTime)} · ${formatPOSDateTime(ticketTime)}`];
            const orderNote=String(first.order_notes||"").trim();
            if(orderNote)receipt.push("Order note: "+orderNote);
            receipt.push("--------------------------------");
            groupTickets.forEach(item=>{const options=formatItemOptionNames(item.options),quantity=Number(item.quantity||0),cancelled=Number(item.cancelled_quantity||0);receipt.push(`${quantity<=0&&cancelled>0?"CANCELLED: ":""}${item.item_name||"Item"} x${quantity}${cancelled>0?` (cancelled x${cancelled})`:""}`);if(options)receipt.push(`  + ${options}`);});
            receipt.push("--------------------------------", "KITCHEN COPY", "", "");
            const text=receipt.join("\n");
            let assignedPrinter=(window.cafePrinters||[]).find(printer=>Number(printer.id)===Number(first.printer_id||0));
            if(options.auto&&!Number(first.printer_id||0)){
                let availablePrinters=Array.isArray(window.cafePrinters)?window.cafePrinters:[];
                if(!availablePrinters.some(printer=>printer.is_default&&printer.active!==false)){
                    availablePrinters=await api("/printers?source=order");
                    window.cafePrinters=availablePrinters;
                }
                assignedPrinter=availablePrinters.find(printer=>printer.is_default&&printer.active!==false)||null;
                if(!assignedPrinter)throw new Error("No default printer is configured for unassigned KOT items.");
            }
            const printerId=Number(assignedPrinter?.id||first.printer_id||0);
            const printerType=assignedPrinter?.connection_type||first.printer_connection_type||"";
            const printerName=assignedPrinter?.name||first.printer_name||"";
            const printerPaperWidth=assignedPrinter?.paper_width||first.printer_paper_width||appSettings.paperWidth||"80";
            const kotFontSize=Math.min(24,Math.max(8,Math.round(Number(appSettings.kotPrintFontSize)||12)));
            if(printerId&&printerType==="local"){
                if(window.cafePOSDesktop?.printReceipt){
                    const result=await window.cafePOSDesktop.printReceipt({printerName,receipt:text,paperWidth:printerPaperWidth,fontSize:kotFontSize,bold:true});
                    if(!result?.success)throw new Error(result?.error||"Windows could not send the KOT to the selected printer.");
                }else{
                    const response=await fetch((window.CAFE_PRINT_SERVICE_URL||"http://127.0.0.1:18181")+"/print",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({printerName,receipt:text,paperWidth:printerPaperWidth,fontSize:kotFontSize,bold:true,copies:1})});
                    const result=await response.json().catch(()=>({}));if(!response.ok)throw new Error(result.error||"Windows print service rejected the KOT.");
                }
            }else if(printerId&&printerType==="network"){
                await api(`/printers/${printerId}/print?source=kot`,{method:"POST",body:JSON.stringify({receipt:text,settings:{...appSettings,kotPrintFontSize:kotFontSize},copies:1})});
            }else if(printerId&&printerType==="bluetooth"){
                if(options.auto&&!window.cafePOSDesktop)throw new Error(`Bluetooth printer “${printerName}” needs a manual connection in the browser. Assign a local or network printer for automatic KOT printing.`);
                if(options.quiet)throw new Error(`Bluetooth printer “${printerName}” needs an interactive connection. Assign a local or network printer for automatic counter printing.`);
                await sendBluetoothPrinterText({...assignedPrinter,name:printerName,bluetooth_name:assignedPrinter?.bluetooth_name||first.printer_bluetooth_name,service_uuid:assignedPrinter?.service_uuid||first.printer_service_uuid,characteristic_uuid:assignedPrinter?.characteristic_uuid||first.printer_characteristic_uuid},text,true,{fontSize:kotFontSize,bold:true});
            }else{
                if(options.auto||options.quiet)throw new Error("No printer is assigned to this KOT group and no usable default printer is available.");
                const win=options.printWindow&&!options.printWindow.closed?options.printWindow:window.open("","_blank","width=420,height=700");
                if(!win)return alert("Please allow pop-ups to print KOT.");
                usedPrintWindow=true;
                const noteHtml=first.order_notes?'<p class="order-note"><strong>Order note:</strong> '+esc(first.order_notes)+'</p>':'';const rows=groupTickets.map(item=>{const options=formatItemOptionNames(item.options),quantity=Number(item.quantity||0),cancelled=Number(item.cancelled_quantity||0),fullyCancelled=quantity<=0&&cancelled>0;return `<div class="item ${fullyCancelled?"cancelled":""}"><span>${fullyCancelled?`<del>${esc(item.item_name||"Item")}</del>`:esc(item.item_name||"Item")}${options?`<small>${esc(options)}</small>`:""}</span><strong>${cancelled?`<del>(${cancelled})</del> `:""}${quantity>0?`× ${quantity}`:cancelled?"0":"× 0"}</strong></div>`;}).join("");
                win.document.open();
                win.document.write(`<!doctype html><html><head><title>KITCHEN ORDER TICKET · #${Number(first.ticket_number||1)}</title><style>body{font:${kotFontSize}px Arial;width:300px;margin:0 auto;padding:15px;color:#111;font-weight:700}h2,.center{text-align:center}.line{border-top:1px dashed;margin:12px 0}.order-note{padding:8px;border:1px dashed #777;font-weight:bold}.item{display:flex;justify-content:space-between;gap:12px;margin:12px 0;font-weight:bold}.item small{display:block;font-weight:bold;margin-top:4px}.item.cancelled{color:#777}.item del{color:#777}.footer{text-align:center;font-weight:bold}</style></head><body><h2>KITCHEN ORDER TICKET</h2><div class="center">Ticket: <b>#${Number(first.ticket_number||1)}</b></div><div class="line"></div><p>Type: ${esc(first.order_type||"-")}<br>Received: <b>${esc(formatKOTAge(ticketTime))}</b><br>${esc(formatPOSDateTime(ticketTime))}</p>${noteHtml}<div class="line"></div>${rows}<div class="line"></div><div class="footer">KITCHEN COPY</div><script>window.onload=()=>window.print()<\/script></body></html>`);
                win.document.close();
            }
        }
        if(!options.quiet)showProfileToast("KOT sent to the assigned group printers.");
        return {success:true,printWindowOpen:usedPrintWindow};
    }catch(error){
        if(options.quiet)throw error;
        if(options.auto){showProfileToast("Automatic KOT print failed: "+(error?.message||"Check the printer setup and try again."));return {success:false,error};}
        if(isBluetoothSelectionCancelled(error)){
            showProfileToast("Bluetooth printer selection was cancelled. Choose a printer to send the KOT.");
            return {success:false,error};
        }
        console.error("Print KOT failed:",error);
        alert("Unable to print KOT: "+(error?.message||"Windows could not send the print job. Check that the printer is installed and online, then retry."));
        return {success:false,error};
    }
}

// ==========================================
// MENU MANAGEMENT
// ==========================================

const MENU_ITEM_TAG_OPTIONS=[
    {label:"Veg",key:"veg"},
    {label:"Non-Veg",key:"non-veg"},
    {label:"Beverage",key:"beverage"},
    {label:"Egg",key:"egg"},
    {label:"Chef Special",key:"chef-special"}
];
function menuTagKey(value){return String(value||"").trim().toLocaleLowerCase().replace(/[^a-z0-9]/g,"");}
function menuTagOption(value){
    const key=menuTagKey(value);
    return MENU_ITEM_TAG_OPTIONS.find(option=>menuTagKey(option.label)===key||option.key.replace(/-/g,"")===key)||null;
}
function renderMenuItemTagBadges(tags,containerClass="menu-item-tags"){
    const values=Array.isArray(tags)?tags:[];
    if(!values.length)return "";
    return `<div class="${containerClass}">${values.map(value=>{
        const option=menuTagOption(value),label=option?.label||String(value||"").trim();
        if(!label)return "";
        const token=(option?.key||"other").replace(/[^a-z0-9-]/g,"");
        return `<span class="menu-item-tag menu-tag-badge menu-tag-${token}" title="${esc(label)}"><span class="menu-tag-icon" aria-hidden="true"></span><span>${esc(label)}</span></span>`;
    }).join("")}</div>`;
}
function setMenuTagPicker(tags=[]){
    const values=Array.isArray(tags)?tags:[];
    const selected=new Set(values.map(menuTagKey));
    document.querySelectorAll("#menuTagPicker input[type=checkbox]").forEach(input=>{input.checked=selected.has(menuTagKey(input.value));if(!input.dataset.summaryBound){input.addEventListener("change",updateMenuTagPickerSummary);input.dataset.summaryBound="true";}});
    updateMenuTagPickerSummary();
    const legacy=values.filter(value=>!menuTagOption(value));
    const legacyBox=document.getElementById("menuLegacyTags");
    if(legacyBox){legacyBox.hidden=!legacy.length;legacyBox.innerHTML=legacy.length?`Existing custom tags will be kept: ${legacy.map(value=>`<span class="menu-legacy-tag">${esc(value)}</span>`).join(" ")}`:"";}
}
function updateMenuTagPickerSummary(){
    const summary=document.getElementById("menuTagPickerSummary");
    if(!summary)return;
    const selected=[...document.querySelectorAll("#menuTagPicker input[type=checkbox]:checked")].map(input=>input.value);
    summary.textContent=selected.length?selected.map(value=>menuTagOption(value)?.label||value).join(", "):"Choose item tags";
}
function selectedMenuItemTags(existingTags=[]){
    const selected=[...document.querySelectorAll("#menuTagPicker input[type=checkbox]:checked")].map(input=>menuTagOption(input.value)?.label||input.value);
    const legacy=(Array.isArray(existingTags)?existingTags:[]).filter(value=>!menuTagOption(value));
    return [...new Set([...selected,...legacy])];
}

let menuManagementCommittedSearch="";
async function loadMenuManagement(){
    try{
        await loadMenuCategories();
        currentMenu=await loadMenuItems();
        setText('menuItemCount',currentMenu.length);
        try{kotGroups=await api('/kot-groups');}catch(_){kotGroups=kotGroups||[];}
        try{await loadMenuOptionSets();}catch(_){menuOptionSets=[];}
        renderMenuOptionSetsOverview();
        const list=document.querySelector('#menu .menu-list');
        if(!list)return;
        const previousCategory=String(document.getElementById('menuManagementCategory')?.value||'');
        const categories=[...new Set([...(menuCategories||[]).map(category=>String(category.name||'').trim()),...currentMenu.map(item=>String(item.category||'').trim())].filter(Boolean))].sort((a,b)=>a.localeCompare(b));
        list.innerHTML=`<div class="menu-modern-head"><div><strong id="menuManagementFilteredCount">${currentMenu.length}</strong><span>menu items</span></div><div class="menu-modern-actions"><input id="menuManagementSearch" type="search" placeholder="Search item, category, variant…" oninput="filterMenuManagement()"><select id="menuManagementCategory" aria-label="Filter menu items by category" onchange="filterMenuManagement()"><option value="">All categories</option>${categories.map(category=>`<option value="${esc(category)}">${esc(category)}</option>`).join('')}</select><select id="menuManagementNature" onchange="filterMenuManagement()"><option value="">All types</option><option>Goods</option><option>Service</option></select></div></div><div id="menuManagementGrid" class="menu-management-grid"></div>`;
        if(categories.includes(previousCategory))document.getElementById('menuManagementCategory').value=previousCategory;
        const searchInput=document.getElementById("menuManagementSearch");
        if(searchInput){
            searchInput.value=menuManagementCommittedSearch;
            searchInput.onkeydown=event=>{if(event.key==="Enter"){event.preventDefault();commitMenuManagementSearch();}};
            searchInput.onsearch=()=>commitMenuManagementSearch();
        }
        renderMenuManagementCards();
        renderMenuCategoryMaster();
    }catch(e){console.error('Menu management failed:',e);}
}
function filterMenuManagement(){renderMenuManagementCards();}
function commitMenuManagementSearch(){menuManagementCommittedSearch=String(document.getElementById("menuManagementSearch")?.value||"").trim();renderMenuManagementCards();}

function renderMenuManagementCards(){
    const grid=document.getElementById('menuManagementGrid');
    if(!grid)return;
    const q=String(menuManagementCommittedSearch||'').toLowerCase();
    const nature=String(document.getElementById('menuManagementNature')?.value||'');
    const category=String(document.getElementById('menuManagementCategory')?.value||'').trim().toLocaleLowerCase();
    const items=currentMenu.filter(item=>{
        const hay=`${item.name} ${item.sku||''} ${item.description||''} ${(item.tags||[]).join(' ')} ${item.category} ${item.nature} ${(item.variants||[]).map(v=>v.name).join(' ')}`.toLowerCase();
        return(!q||hay.includes(q))&&(!nature||item.nature===nature)&&(!category||String(item.category||'').trim().toLocaleLowerCase()===category);
    });
    const count=document.getElementById('menuManagementFilteredCount');if(count)count.textContent=String(items.length);
    grid.innerHTML=items.length?items.map(item=>{
        const channel=item.channel_prices||{},variants=item.variants||[],available=item.available!==false;
        const image=item.image_url||item.imageUrl||'';
        const visual=image?`<div class="menu-admin-icon has-image"><img class="menu-admin-photo" src="${esc(image)}" alt="${esc(item.name)}" loading="lazy" decoding="async"></div>`:`<div class="menu-admin-icon">${menuIcon(item.category)}</div>`;
        return `<article class="menu-admin-card ${available?'':'disabled'}">
          <div class="menu-admin-top">${visual}<div><h3>${esc(item.name)}</h3><p>${esc(item.category)} · ${esc(item.nature||'Goods')} · ${esc(item.unit||'ea')}</p></div><span class="menu-availability ${available?'active':'inactive'}">${available?'Available':'Hidden from menu'}</span></div>
          <div class="menu-item-description-meta"><span class="menu-admin-sku">SKU · ${esc(item.sku||'—')}</span>${item.is_open_item===true?'<span class="menu-open-item-badge">Open item · editable on bill</span>':''}${item.description?`<p>${esc(item.description)}</p>`:''}${renderMenuItemTagBadges(item.tags)}</div>
          <div class="menu-admin-price-row"><div><small>Base</small><strong>${money(item.price)}</strong></div><div><small>Tax</small><strong>${esc(menuTaxLabel(item))} · ${esc(item.tax_mode||'exclusive')}</strong></div></div>
          <div class="menu-channel-chips">${POS_CHANNELS.filter(saleChannel=>!Array.isArray(item.sales_channels)||item.sales_channels.includes(saleChannel.key)).map(saleChannel=>`<span>${esc(saleChannel.label)} ${money(channel[saleChannel.key]??item.price)}</span>`).join('')}</div>
          ${variants.length?`<div class="menu-variant-list"><strong>Variants</strong>${variants.map(v=>`<span>${esc(v.name)} · ${money(resolveMenuPrice(item,v))}</span>`).join('')}</div>`:''}
          <div class="menu-admin-actions"><button type="button" class="table-action-btn" onclick="openMenuPriceEditor(${Number(item.id)})">💰 Manage prices</button><button type="button" class="table-action-btn" onclick="editMenuItem(${Number(item.id)})">Edit details</button><label class="menu-availability-toggle"><input type="checkbox" ${available?'checked':''} onchange="setMenuItemAvailability(${Number(item.id)},this.checked)" aria-label="Enable ${esc(item.name)} in the POS"><span>${available?'POS On':'POS Off'}</span></label></div>
        </article>`;
    }).join(''):'<div class="menu-empty-state">No matching menu items.</div>';
    grid.querySelectorAll('.menu-admin-photo').forEach(image=>image.addEventListener('error',()=>image.closest('.menu-admin-icon')?.remove(),{once:true}));
}

let menuPriceEditingId=null;
function openMenuPriceEditor(id){
    const item=currentMenu.find(row=>Number(row.id)===Number(id));
    if(!item)return;
    menuPriceEditingId=Number(item.id);
    const prices=item.channel_prices||{};
    document.getElementById('menuPriceModalTitle').textContent=`Manage prices · ${item.name}`;
    document.getElementById('managedMenuBasePrice').value=item.price??0;
    document.getElementById('managedMenuChannelPrices').innerHTML=POS_CHANNELS.map(channel=>`<div class="form-group"><label for="managedMenuPrice_${channel.key}">${esc(channel.label)} price</label><input id="managedMenuPrice_${channel.key}" type="number" min="0" step="0.01" value="${Number(prices[channel.key]??item.price??0)}"></div>`).join('');
    document.getElementById('menuVariantPriceEditor').innerHTML=(item.variants||[]).map(variant=>`<div class="menu-price-variant-row" data-id="${Number(variant.id)}"><strong>${esc(variant.name)}${variant.unit?' · '+esc(variant.unit):''}</strong><div class="menu-price-variant-channels"><label>Base price<input class="managed-menu-variant-price" type="number" min="0" step="0.01" data-id="${Number(variant.id)}" value="${Number(variant.price||0)}" aria-label="${esc(variant.name)} base price"></label>${POS_CHANNELS.map(channel=>`<label>${esc(channel.label)}<input class="managed-menu-variant-channel-price" type="number" min="0" step="0.01" data-channel="${esc(channel.key)}" value="${variant.channel_prices?.[channel.key]??''}" placeholder="Use base price" aria-label="${esc(variant.name)} ${esc(channel.label)} price"></label>`).join('')}</div></div>`).join('')||'<p class="access-muted">This item has no size variants.</p>';
    document.getElementById('menuPriceModal').style.display='flex';
}
function closeMenuPriceEditor(){document.getElementById('menuPriceModal').style.display='none';menuPriceEditingId=null;}
async function saveMenuPriceEditor(){
    if(!menuPriceEditingId)return;
    const fields={price:document.getElementById('managedMenuBasePrice').value};
    const channelPrices={};
    for(const channel of POS_CHANNELS){const value=document.getElementById('managedMenuPrice_'+channel.key)?.value;if(value===''||!Number.isFinite(Number(value))||Number(value)<0)return alert(`Enter a valid ${channel.label} price.`);channelPrices[channel.key]=Number(value);}
    if(Object.values(fields).some(value=>value===''||!Number.isFinite(Number(value))||Number(value)<0))return alert('Enter a valid price in every field.');
    const variantRows=[...document.querySelectorAll('#menuVariantPriceEditor .menu-price-variant-row')];
    const variantInputs=variantRows.map(row=>row.querySelector('.managed-menu-variant-price'));
    const channelInputs=[...document.querySelectorAll('#menuVariantPriceEditor .managed-menu-variant-channel-price')];
    if(variantInputs.some(input=>input.value===''||!Number.isFinite(Number(input.value))||Number(input.value)<0)||channelInputs.some(input=>input.value!==''&&(!Number.isFinite(Number(input.value))||Number(input.value)<0)))return alert('Enter a valid base price and any channel-specific prices.');
    const payload={price:Number(fields.price),channelPrices,variants:variantRows.map(row=>({id:Number(row.dataset.id),price:Number(row.querySelector('.managed-menu-variant-price').value),channelPrices:Object.fromEntries([...row.querySelectorAll('.managed-menu-variant-channel-price')].filter(input=>input.value!=='').map(input=>[input.dataset.channel,Number(input.value)]))}))};
    try{await api(`/menu/${menuPriceEditingId}/prices`,{method:'PATCH',body:JSON.stringify(payload)});closeMenuPriceEditor();await loadMenuManagement();await loadMenu();showProfileToast('Menu prices updated.');}
    catch(error){alert(error.message||'Could not update menu prices.');}
}

async function setMenuItemAvailability(id,available){
    try{
        await api(available?`/menu/${id}/enable`:`/menu/${id}`,{method:available?'PUT':'DELETE'});
        await loadMenuManagement();
        await loadMenu();
        showProfileToast(available?'Item is back on the menu.':'Item is hidden from the menu.');
    }catch(error){
        alert(error.message||'Could not change item availability.');
        await loadMenuManagement();
    }
}

let restaurantMenuPublication=null;
let qrMenuCategoryNames=[];
let qrCategoryOrder=[];
async function editMenuItem(id){const item=currentMenu.find(x=>Number(x.id)===Number(id));if(item)openAddMenuModal(item);}
function renderMenuChannelFields(selectedChannels=null, channelPrices={}, basePrice=0){
    const availability=document.getElementById('menuChannelAvailability'),prices=document.getElementById('menuChannelPriceGrid');
    const normalizedSelection=normalizeMenuSaleChannelKeys(selectedChannels);
    const selected=new Set(normalizedSelection===null?POS_CHANNELS.map(channel=>channel.key):normalizedSelection);
    if(availability)availability.innerHTML=POS_CHANNELS.map(channel=>`<label class="menu-channel-availability-choice"><input type="checkbox" value="${esc(channel.key)}" ${selected.has(channel.key)?'checked':''}><span><strong>${esc(channel.label)}</strong>${channel.qrMenu?'<small>Guest QR ordering</small>':''}</span></label>`).join('');
    if(prices)prices.innerHTML=POS_CHANNELS.map(channel=>`<div class="form-group"><label for="menuPrice_${channel.key}">${esc(channel.label)} price</label><input id="menuPrice_${channel.key}" type="number" min="0" step="0.01" value="${Number(channelPrices[channel.key]??basePrice??0)}"></div>`).join('');
}
function openAddMenuModal(item=null){
    editingMenuItemId=item?.id||null;
    currentMenuImageData=item?.image_url||item?.imageUrl||null;pendingMenuImageBlob=null;menuImageWasCleared=false;releaseImagePreviewUrl(menuImagePreviewUrl);menuImagePreviewUrl=null;setImageUploadStatus('menuImageUploadStatus','','');
    populateMenuCategorySelect(item?.category||'');
    document.getElementById('addMenuModalTitle').textContent=editingMenuItemId?'Edit Menu Item':'Add Menu Item';
    document.getElementById('menuName').value=item?.name||'';
    document.getElementById('menuSku').value=item?.sku||'';
    document.getElementById('menuDescription').value=item?.description||'';
    setMenuTagPicker(item?.tags||[]);
    document.getElementById('menuPrice').value=item?.price??'';
    document.getElementById('menuCategory').value=item?.category||'';
    document.getElementById('menuNature').value=item?.nature||'Goods';
    document.getElementById('menuIsOpenItem').checked=item?.is_open_item===true||item?.isOpenItem===true;
    document.getElementById('menuUnit').value=item?.unit||'ea';
    document.getElementById('menuTaxProfile').value=Number(item?.tax_rate||5)===0?'0':Number(item?.tax_rate||5)===18?'18':Number(item?.tax_rate||5)===28?'28':'5';
    document.getElementById('menuTaxMode').value=item?.tax_mode||'exclusive';
    const channelPrices=item?.channel_prices||{};
    renderMenuChannelFields(item?.sales_channels,channelPrices,item?.price||0);
    const file=document.getElementById('menuImageFile');
    if(file)file.value='';
    renderMenuItemImagePreview();
    const optionDisclosure=document.getElementById('menuOptionSetDisclosure');
    if(optionDisclosure)optionDisclosure.open=false;
    renderMenuOptionSetPicker(item?.option_set_ids||[]);
    renderMenuVariantsEditor(item?.variants||[]);
    syncMenuOpenItemFields();
    document.getElementById('addMenuModal').style.display='flex';
}
function syncMenuOpenItemFields(){
    const openItem=document.getElementById('menuIsOpenItem')?.checked===true;
    const variants=document.getElementById('menuVariantsSection');
    const options=document.getElementById('menuItemOptionsSection');
    if(variants)variants.hidden=openItem;
    if(options)options.hidden=openItem;
}
function closeAddMenuModal(){document.getElementById('addMenuModal').style.display='none';document.getElementById('menuTagPicker')?.removeAttribute('open');editingMenuItemId=null;currentMenuImageData=null;pendingMenuImageBlob=null;menuImageWasCleared=false;releaseImagePreviewUrl(menuImagePreviewUrl);menuImagePreviewUrl=null;setImageUploadStatus('menuImageUploadStatus','','');}
function menuVariantEditorRow(variant={}){const selected=new Set((variant.option_set_ids||variant.optionSetIds||[]).map(String));const options=menuOptionSets.length?menuOptionSets.map(set=>`<label class="variant-option-set-choice"><input class="variant-option-set" type="checkbox" value="${esc(set.id)}" ${selected.has(String(set.id))?'checked':''}><span><strong>${esc(set.name)}</strong><small>${Number(set.minSelections||0)}–${Number(set.maxSelections||1)} choices · ${(set.options||[]).length} options</small></span></label>`).join(''):'<div class="variant-option-set-empty">Create option sets first. Item-wide options are inherited by every variant.</div>';return `<div class="variant-editor-card"><div class="variant-editor-row"><input class="variant-name" placeholder="Variant (Small / Large)" value="${esc(variant.name||'')}"><input class="variant-sku" placeholder="SKU" value="${esc(variant.sku||'')}"><input class="variant-price" type="number" min="0" step="0.01" placeholder="Base price" value="${variant.price??''}"><select class="variant-unit"><option value="ea" ${variant.unit==='ea'?'selected':''}>ea</option><option value="g" ${variant.unit==='g'?'selected':''}>g</option><option value="kg" ${variant.unit==='kg'?'selected':''}>kg</option><option value="ml" ${variant.unit==='ml'?'selected':''}>ml</option><option value="lt" ${variant.unit==='lt'?'selected':''}>lt</option></select><button type="button" class="cancel-btn variant-remove" onclick="this.closest('.variant-editor-card').remove()">✕</button></div><details class="variant-editor-details"><summary>Channel prices &amp; add-ons for this size</summary><div class="variant-editor-panel"><div class="variant-channel-price-grid">${POS_CHANNELS.map(channel=>`<label>${esc(channel.label)} price<input class="variant-channel-price" type="number" min="0" step="0.01" data-channel="${esc(channel.key)}" value="${variant.channel_prices?.[channel.key]??variant.channelPrices?.[channel.key]??''}" placeholder="Use base price"></label>`).join('')}</div><div><span class="menu-eyebrow">VARIANT ADD-ONS</span><p class="access-muted">Item-wide add-ons still apply. Select extra option sets for this variant only.</p><div class="variant-option-set-list">${options}</div></div></div></details></div>`;}
function renderMenuVariantsEditor(variants=[]){const wrap=document.getElementById('menuVariantsEditor');if(wrap)wrap.innerHTML=(variants||[]).map(menuVariantEditorRow).join('');}
function addMenuVariantRow(){document.getElementById('menuVariantsEditor')?.insertAdjacentHTML('beforeend',menuVariantEditorRow({}));}
function renderMenuItemImagePreview(){const box=document.getElementById('menuImagePreview');if(!box)return;box.innerHTML=currentMenuImageData?`<img src="${esc(currentMenuImageData)}" alt="Menu item preview" loading="lazy" decoding="async">`:'<span>No image selected</span>';}
async function previewMenuItemImage(file){
    if(!file)return;
    try{
        const blob=await optimizeImageForStorage(file,800,250*1024,2*1024*1024);
        releaseImagePreviewUrl(menuImagePreviewUrl);
        pendingMenuImageBlob=blob;menuImagePreviewUrl=URL.createObjectURL(blob);currentMenuImageData=menuImagePreviewUrl;menuImageWasCleared=false;
        setImageUploadStatus('menuImageUploadStatus',`Optimized · ${(blob.size/1024).toFixed(0)} KB · ready to upload`,'ready');renderMenuItemImagePreview();
    }catch(error){const input=document.getElementById('menuImageFile');if(input)input.value='';setImageUploadStatus('menuImageUploadStatus','', '');alert(error.message||'Unable to read this image.');}
}
function clearMenuItemImage(){releaseImagePreviewUrl(menuImagePreviewUrl);menuImagePreviewUrl=null;pendingMenuImageBlob=null;currentMenuImageData=null;menuImageWasCleared=true;const file=document.getElementById('menuImageFile');if(file)file.value='';setImageUploadStatus('menuImageUploadStatus','Image will be removed when you save.','ready');renderMenuItemImagePreview();}
function renderMenuOptionSetPicker(selected=[]){
    const box=document.getElementById('menuOptionSetPicker');if(!box)return;
    const knownIds=new Set(menuOptionSets.map(set=>String(set.id)));
    menuOptionSetSelectionOrder=[...new Set((selected||[]).map(String).filter(id=>knownIds.has(id)))];
    const byId=new Map(menuOptionSets.map(set=>[String(set.id),set]));
    const selectedMarkup=menuOptionSetSelectionOrder.map((id,index)=>{
        const set=byId.get(id);if(!set)return '';
        return `<div class="menu-option-set-selected-row"><label class="menu-option-set-choice"><input type="checkbox" value="${esc(id)}" checked aria-label="Remove ${esc(set.name)} from this item" onchange="toggleMenuOptionSetSelection('${esc(id)}',this.checked)"><span><strong>${esc(set.name)}</strong><small>${Number(set.minSelections||0)}–${Number(set.maxSelections||1)} choices · ${(set.options||[]).length} options</small></span></label><div class="menu-option-set-order-actions"><span>${index+1}</span><button type="button" aria-label="Move ${esc(set.name)} up" title="Move up" ${index===0?'disabled':''} onclick="moveMenuOptionSetSelection(${index},-1)">↑</button><button type="button" aria-label="Move ${esc(set.name)} down" title="Move down" ${index===menuOptionSetSelectionOrder.length-1?'disabled':''} onclick="moveMenuOptionSetSelection(${index},1)">↓</button></div></div>`;
    }).join('');
    const selectedIds=new Set(menuOptionSetSelectionOrder);
    const availableSets=menuOptionSets.filter(set=>!selectedIds.has(String(set.id)));
    const availableMarkup=availableSets.map(set=>`<label class="menu-option-set-choice"><input type="checkbox" value="${esc(set.id)}" aria-label="Add ${esc(set.name)} to this item" onchange="toggleMenuOptionSetSelection('${esc(set.id)}',this.checked)"><span><strong>${esc(set.name)}</strong><small>${Number(set.minSelections||0)}–${Number(set.maxSelections||1)} choices · ${(set.options||[]).length} options</small></span></label>`).join('');
    box.innerHTML=menuOptionSets.length?`<section class="menu-option-set-order-section"><div class="menu-option-set-order-heading"><strong>Selected options</strong><small>Use the arrows to choose the order customers see.</small></div><div class="menu-option-set-selected-list">${selectedMarkup||'<p class="menu-option-set-order-empty">No option sets selected yet.</p>'}</div></section><section class="menu-option-set-available-section"><div class="menu-option-set-order-heading"><strong>Available option sets</strong><small>Select each set to attach it to this item.</small></div><div class="menu-option-set-available-list">${availableMarkup||'<p class="menu-option-set-order-empty">All saved option sets are already attached.</p>'}</div></section>`:'<span class="access-muted">No option sets yet. Create one to attach it to this item.</span>';
    updateMenuOptionSetDisclosure();
}
function toggleMenuOptionSetSelection(id,selected){
    const key=String(id);
    if(selected&&!menuOptionSetSelectionOrder.includes(key))menuOptionSetSelectionOrder.push(key);
    else if(!selected)menuOptionSetSelectionOrder=menuOptionSetSelectionOrder.filter(value=>value!==key);
    renderMenuOptionSetPicker(menuOptionSetSelectionOrder);
}
function moveMenuOptionSetSelection(index,direction){
    const target=index+direction;
    if(index<0||target<0||index>=menuOptionSetSelectionOrder.length||target>=menuOptionSetSelectionOrder.length)return;
    [menuOptionSetSelectionOrder[index],menuOptionSetSelectionOrder[target]]=[menuOptionSetSelectionOrder[target],menuOptionSetSelectionOrder[index]];
    renderMenuOptionSetPicker(menuOptionSetSelectionOrder);
}
function updateMenuOptionSetDisclosure(){const summary=document.getElementById('menuOptionSetSelectionSummary');if(!summary)return;const count=menuOptionSetSelectionOrder.length;summary.textContent=count?`${count} option set${count===1?'':'s'} selected · order applied to billing and QR menu`:menuOptionSets.length?'Choose and arrange saved option sets':'No saved option sets yet';}
async function saveMenuItemV2(){
    const wasEditing=Boolean(editingMenuItemId),name=document.getElementById('menuName').value.trim(),price=Number(document.getElementById('menuPrice').value),category=document.getElementById('menuCategory').value.trim();
    const isOpenItem=document.getElementById('menuIsOpenItem')?.checked===true;
    if(!name||!Number.isFinite(price)||price<0||!category)return alert('Enter valid menu details.');
    const taxMap={0:{rate:0,cgst:0,sgst:0,igst:0,label:'Tax 0%'},5:{rate:5,cgst:2.5,sgst:2.5,igst:5,label:'GST 5%'},18:{rate:18,cgst:9,sgst:9,igst:18,label:'GST 18%'},28:{rate:28,cgst:14,sgst:14,igst:28,label:'GST 28%'}};
    const t=taxMap[document.getElementById('menuTaxProfile').value]||taxMap[5],channelPrices={};
    const salesChannels=[...document.querySelectorAll('#menuChannelAvailability input:checked')].map(input=>input.value);
    if(!salesChannels.length)return alert('Choose at least one sale channel for this item.');
    for(const channel of POS_CHANNELS){const raw=String(document.getElementById('menuPrice_'+channel.key)?.value||'').trim();if(raw!==''){const value=Number(raw);if(Number.isFinite(value)&&value>=0)channelPrices[channel.key]=value;}}
    const variants=[];
    for(const row of document.querySelectorAll('#menuVariantsEditor .variant-editor-card')){
        const variantName=row.querySelector('.variant-name')?.value.trim(),variantPrice=Number(row.querySelector('.variant-price')?.value),variantChannelPrices={};
        for(const input of row.querySelectorAll('.variant-channel-price')){const raw=String(input.value||'').trim();if(raw==='')continue;const value=Number(raw);if(!Number.isFinite(value)||value<0)return alert(`Enter a valid ${input.dataset.channel} price for ${variantName||'the variant'}.`);variantChannelPrices[input.dataset.channel]=value;}
        if(variantName&&(!Number.isFinite(variantPrice)||variantPrice<0))return alert(`Enter a valid base price for ${variantName}.`);
        if(variantName)variants.push({name:variantName,sku:row.querySelector('.variant-sku')?.value.trim(),price:variantPrice,unit:row.querySelector('.variant-unit')?.value||'ea',channelPrices:variantChannelPrices,optionSetIds:[...row.querySelectorAll('.variant-option-set:checked')].map(input=>input.value)});
    }
    const existing=editingMenuItemId?currentMenu.find(x=>Number(x.id)===Number(editingMenuItemId)):null;
    const payload={name,sku:document.getElementById('menuSku').value.trim(),description:document.getElementById('menuDescription').value.trim(),tags:selectedMenuItemTags(existing?.tags||[]),price,category,nature:document.getElementById('menuNature').value,unit:document.getElementById('menuUnit').value,taxRate:t.rate,cgstRate:t.cgst,sgstRate:t.sgst,igstRate:t.igst,taxLabel:t.label,taxMode:document.getElementById('menuTaxMode').value,channelPrices,salesChannels,variants:isOpenItem?[]:variants,optionSetIds:isOpenItem?[]:menuOptionSetSelectionOrder.slice(),isOpenItem,available:existing?existing.available!==false:true};
    try{
        const saved=await api(editingMenuItemId?`/menu/${editingMenuItemId}`:'/menu',{method:editingMenuItemId?'PUT':'POST',body:JSON.stringify(payload)});
        const itemId=Number(saved?.menu?.id||editingMenuItemId||0);
        if(!wasEditing&&itemId)editingMenuItemId=itemId;
        if(pendingMenuImageBlob){
            setImageUploadStatus('menuImageUploadStatus','Uploading image…','uploading');
            const uploaded=await uploadManagedImage('item',itemId,pendingMenuImageBlob,'menuImageUploadStatus');
            releaseImagePreviewUrl(menuImagePreviewUrl);menuImagePreviewUrl=null;pendingMenuImageBlob=null;menuImageWasCleared=false;currentMenuImageData=uploaded.imageUrl;
            setImageUploadStatus('menuImageUploadStatus',`Uploaded · ${(uploaded.size/1024).toFixed(0)} KB`,'success');
        }else if(menuImageWasCleared){
            setImageUploadStatus('menuImageUploadStatus','Removing image…','uploading');
            await api(`/image-storage/item/${itemId}`,{method:'DELETE'});
            menuImageWasCleared=false;currentMenuImageData=null;setImageUploadStatus('menuImageUploadStatus','Image removed.','success');
        }
        closeAddMenuModal();await loadMenuManagement();await loadMenu();showProfileToast(wasEditing?'Menu item updated successfully.':'Menu item added successfully.',true);
    }catch(error){setImageUploadStatus('menuImageUploadStatus',error.message||'Could not save menu item image.','error');alert(error.message);}
}
function optionSetNewId(){return `${Date.now()}_${Math.random().toString(36).slice(2,8)}`;}
function renderMenuOptionSetsOverview(){
    const list=document.getElementById('menuOptionSetOverviewList');
    setText('menuOptionSetCount',menuOptionSets.length);
    if(!list)return;
    list.innerHTML=menuOptionSets.length?menuOptionSets.map(set=>`<article class="menu-option-set-summary-card"><div class="menu-option-set-summary-top"><span class="menu-option-set-summary-icon">🧩</span><span class="menu-option-set-summary-count">${(set.options||[]).length} choices</span></div><h3>${esc(set.name)}</h3><p>${Number(set.minSelections||0)}–${Number(set.maxSelections||1)} selections allowed</p><div class="menu-option-set-summary-choices">${(set.options||[]).slice(0,5).map(option=>`<span>${esc(option.name)}</span>`).join('')}${(set.options||[]).length>5?`<small>+${set.options.length-5} more</small>`:''}</div></article>`).join(''):'<div class="menu-option-sets-empty"><span>🧩</span><strong>No item option sets yet</strong><p>Create option sets here, then attach them to menu items.</p><button type="button" class="big-btn" onclick="openOptionSetsModal()">＋ Create an option set</button></div>';
}
async function openOptionSetsModal(){
    try{await loadMenuOptionSets();}catch(error){alert('Could not load option sets: '+error.message);return;}
    if(!currentMenu.length){try{currentMenu=await loadMenuItems();}catch(error){alert('Could not load menu items: '+error.message);return;}}
    renderMenuOptionSetsOverview();renderOptionSetList();newOptionSet();document.getElementById('menuOptionSetsModal').style.display='flex';
}
function closeOptionSetsModal(){document.getElementById('menuOptionSetsModal').style.display='none';renderMenuOptionSetPicker([...document.querySelectorAll('#menuOptionSetPicker input:checked')].map(input=>input.value));}
function renderOptionSetList(selectedId=''){const select=document.getElementById('optionSetSelect');if(!select)return;select.innerHTML=menuOptionSets.map(set=>`<option value="${esc(set.id)}">${esc(set.name)}</option>`).join('');if(selectedId)select.value=String(selectedId);}
function availableOptionMenuItems(){return (currentMenu||[]).filter(item=>item&&item.id&&item.available!==false);}
function renderOptionSetMenuItemChoices(){
    const select=document.getElementById('optionSetMenuItem');if(!select)return;
    const selectedIds=new Set([...document.querySelectorAll('#optionSetItems .option-set-item-row')].map(row=>String(row.dataset.menuItemId||'')));
    const term=String(document.getElementById('optionSetMenuItemSearch')?.value||'').trim().toLocaleLowerCase();
    const choices=availableOptionMenuItems().filter(item=>!selectedIds.has(String(item.id))).filter(item=>!term||`${item.name||''} ${item.category||''}`.toLocaleLowerCase().includes(term));
    const prompt=term?(choices.length?'Choose a matching menu item':'No available menu items match your search'):'Choose an available menu item';
    select.innerHTML=`<option value="">${prompt}</option>`+choices.map(item=>`<option value="${esc(item.id)}">${esc(item.name)}${item.category?` · ${esc(item.category)}`:''} · ${money(item.price||0)}</option>`).join('');
}
function renderOptionSetItems(options=[]){
    const box=document.getElementById('optionSetItems');if(!box)return;
    const linked=[],missing=[];
    (options||[]).forEach(option=>{
        const item=availableOptionMenuItems().find(candidate=>String(candidate.id)===String(option.menuItemId))||availableOptionMenuItems().find(candidate=>String(candidate.name||'').trim().toLowerCase()===String(option.name||'').trim().toLowerCase());
        if(item)linked.push({item,option});else missing.push(option);
    });
    box.innerHTML=linked.map(({item,option})=>`<div class="option-set-item-row" data-menu-item-id="${esc(item.id)}"><input class="option-set-option-id" type="hidden" value="${esc(option.id||'')}"><input class="option-set-menu-item-id" type="hidden" value="${esc(item.id)}"><div class="option-set-item-copy"><strong>${esc(item.name)}</strong><small>Menu price ${money(item.price||0)}</small></div><label>Extra price<input class="option-set-item-price" type="number" min="0" step="0.01" value="${Number(option.price||0)}" aria-label="Extra price for ${esc(item.name)}"></label><button type="button" class="option-set-item-remove" onclick="removeOptionSetMenuItem(this)" aria-label="Remove ${esc(item.name)}">✕</button></div>`).join('')+
        missing.map(option=>`<div class="option-set-legacy-row" data-option-id="${esc(option.id||'')}"><span>“${esc(option.name||'Unnamed option')}” is not an available menu item. Remove it or replace it with a menu item.</span><button type="button" onclick="this.closest('.option-set-legacy-row').remove()">Remove</button></div>`).join('')+
        (linked.length||missing.length?'':'<div class="option-set-items-empty">Add choices from the available menu items above.</div>');
    renderOptionSetMenuItemChoices();
}
function addOptionSetMenuItem(){
    const select=document.getElementById('optionSetMenuItem'),item=availableOptionMenuItems().find(candidate=>String(candidate.id)===String(select?.value||''));if(!item)return;
    const current=[...document.querySelectorAll('#optionSetItems .option-set-item-row')].map(row=>({id:row.querySelector('.option-set-option-id')?.value,menuItemId:row.querySelector('.option-set-menu-item-id')?.value,price:Number(row.querySelector('.option-set-item-price')?.value||0),name:currentMenu.find(candidate=>String(candidate.id)===String(row.dataset.menuItemId))?.name||''}));
    if(current.some(option=>String(option.menuItemId)===String(item.id)))return;
    current.push({id:`${optionSetNewId()}_option`,menuItemId:item.id,name:item.name,price:Number(item.price||0)});renderOptionSetItems(current);
}
function removeOptionSetMenuItem(button){const row=button?.closest('.option-set-item-row');if(!row)return;row.remove();renderOptionSetMenuItemChoices();}
function newOptionSet(){document.getElementById('optionSetSelect').value='';document.getElementById('optionSetId').value='';document.getElementById('optionSetName').value='';document.getElementById('optionSetMin').value='0';document.getElementById('optionSetMax').value='1';const search=document.getElementById('optionSetMenuItemSearch');if(search)search.value='';renderOptionSetItems([]);}
function selectOptionSetForEdit(id){const set=menuOptionSets.find(item=>String(item.id)===String(id));if(!set)return;document.getElementById('optionSetId').value=set.id;document.getElementById('optionSetName').value=set.name;document.getElementById('optionSetMin').value=set.minSelections??0;document.getElementById('optionSetMax').value=set.maxSelections??1;const search=document.getElementById('optionSetMenuItemSearch');if(search)search.value='';renderOptionSetItems(set.options||[]);}
async function saveOptionSet(){
    const existingId=document.getElementById('optionSetId').value||optionSetNewId(),name=document.getElementById('optionSetName').value.trim(),minSelections=Number(document.getElementById('optionSetMin').value||0),maxSelections=Number(document.getElementById('optionSetMax').value||1);
    if(document.querySelector('#optionSetItems .option-set-legacy-row'))return alert('Replace or remove options that are not available menu items before saving this set.');
    const options=[...document.querySelectorAll('#optionSetItems .option-set-item-row')].map(row=>{const menuItemId=Number(row.querySelector('.option-set-menu-item-id')?.value),menuItem=availableOptionMenuItems().find(item=>Number(item.id)===menuItemId),price=Number(row.querySelector('.option-set-item-price')?.value);return menuItem?{id:row.querySelector('.option-set-option-id')?.value||`${optionSetNewId()}_option`,menuItemId,name:menuItem.name,price}:null;}).filter(Boolean);
    if(!name||!options.length||options.some(option=>!Number.isFinite(option.price)||option.price<0)||new Set(options.map(option=>Number(option.menuItemId))).size!==options.length)return alert('Choose a set name and at least one unique, available menu item with a valid extra price.');
    if(!Number.isInteger(minSelections)||!Number.isInteger(maxSelections)||minSelections<0||maxSelections<1||minSelections>maxSelections||maxSelections>options.length)return alert('Check the minimum and maximum selections against the number of options.');
    const item={id:existingId,name,minSelections,maxSelections,options},next=menuOptionSets.filter(set=>String(set.id)!==String(existingId)).concat(item);
    try{const result=await api('/menu-option-sets',{method:'PUT',body:JSON.stringify({optionSets:next})});menuOptionSets=result.optionSets||next;renderMenuOptionSetsOverview();renderOptionSetList(item.id);selectOptionSetForEdit(item.id);renderMenuOptionSetPicker([...document.querySelectorAll('#menuOptionSetPicker input:checked')].map(input=>input.value));showProfileToast('Option set saved successfully.',true);}catch(error){alert(error.message);}
}
async function deleteOptionSet(){const id=document.getElementById('optionSetId').value;if(!id)return;const next=menuOptionSets.filter(set=>String(set.id)!==String(id));try{const result=await api('/menu-option-sets',{method:'PUT',body:JSON.stringify({optionSets:next})});menuOptionSets=result.optionSets||next;renderMenuOptionSetsOverview();renderOptionSetList();newOptionSet();renderMenuOptionSetPicker([...document.querySelectorAll('#menuOptionSetPicker input:checked')].map(input=>input.value));}catch(error){alert(error.message);}}
async function disableMenuItem(id){if(!confirm('Disable this menu item?'))return;try{await api(`/menu/${id}`,{method:'DELETE'});await loadMenuManagement();await loadMenu();}catch(e){alert(e.message);}}
async function enableMenuItem(id){try{await api(`/menu/${id}/enable`,{method:'PUT'});await loadMenuManagement();await loadMenu();}catch(e){alert(e.message);}}

let menuImportRows = [];

function openMenuImportModal() {
    menuImportRows = [];
    const file = document.getElementById("menuImportFile");
    if (file) file.value = "";
    document.getElementById("menuImportFileName").textContent = "No file selected";
    document.getElementById("menuImportStatus").textContent = "Required: Item Name, Category and Price. Item Options uses saved option set names separated by semicolons. Item Tags uses semicolon-separated tags. Variants / Sizes uses Name|Price|Unit|SKU, with multiple variants separated by semicolons. Leave these cells blank to keep current values on matching items; enter CLEAR to remove them.";
    document.getElementById("menuImportPreview").innerHTML = "";
    document.getElementById("menuImportSubmit").disabled = true;
    document.getElementById("menuImportModal").style.display = "flex";
}

function closeMenuImportModal() {
    document.getElementById("menuImportModal").style.display = "none";
}

function downloadMenuImportTemplate() {
    const headers = ["Item Name", "SKU", "Description", "Category", "Price", ...POS_CHANNELS.map(channel=>`${channel.label} Price`), "Sale Channels", "Available", "Nature", "Unit", "Tax Rate", "Tax Mode", "Item Options", "Item Tags", "Variants / Sizes"];
    const example = ["Masala Chai", "", "Freshly brewed spiced tea.", "Hot Drinks", "80", ...POS_CHANNELS.map(()=>"80"), POS_CHANNELS.map(channel=>channel.label).join("; "), "TRUE", "Goods", "cup", "5", "exclusive", "", "Beverage; Veg", "Small|80|cup|; Large|120|cup|"];
    const csv = "\uFEFF" + [headers, example].map(row => row.map(value => `"${String(value).replace(/"/g, '""')}"`).join(",")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    link.download = "cafe-pos-menu-template.csv";
    link.click();
    URL.revokeObjectURL(link.href);
}

async function downloadExistingMenuSpreadsheet() {
    try {
        const [items] = await Promise.all([loadMenuItems(), loadMenuOptionSets()]);
        if (!Array.isArray(items) || !items.length) {
            alert("No existing menu items were found to export.");
            return;
        }
        const headers = ["Item Name", "SKU", "Description", "Category", "Price", ...POS_CHANNELS.map(channel=>`${channel.label} Price`), "Sale Channels", "Available", "Nature", "Unit", "Tax Rate", "Tax Mode", "Item Options", "Item Tags", "Variants / Sizes"];
        const optionSetsById=new Map(menuOptionSets.map(set=>[String(set.id),set]));
        const rows = items.map(item => {
            const channelPrices = item.channel_prices || {};
            const options=(Array.isArray(item.option_set_ids)?item.option_set_ids:[]).map(id=>optionSetsById.get(String(id))?.name).filter(Boolean).join("; ");
            const tags=(Array.isArray(item.tags)?item.tags:[]).join("; ");
            const variants=(Array.isArray(item.variants)?item.variants:[]).map(variant=>[variant.name,variant.price,variant.unit||item.unit||"ea",variant.sku||""].join("|")).join("; ");
            return [
                item.name || "", item.sku || "", item.description || "", item.category || "", item.price ?? "",
                ...POS_CHANNELS.map(channel=>channelPrices[channel.key]??""),
                (Array.isArray(item.sales_channels)?item.sales_channels:POS_CHANNELS.map(channel=>channel.key)).map(key=>getSaleChannel(key)?.label||key).join("; "),
                item.available === false ? "FALSE" : "TRUE", item.nature || "Goods", item.unit || "ea",
                item.tax_rate ?? "", item.tax_mode || "exclusive", options, tags, variants
            ];
        });
        const csvCell = value => `"${String(value ?? "").replace(/"/g, '""')}"`;
        const csv = String.fromCharCode(0xFEFF) + [headers, ...rows].map(row => row.map(csvCell).join(",")).join(String.fromCharCode(13, 10));
        const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = `cafe-pos-existing-menu-${getPOSDateKey()}.csv`;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
        alert("Unable to export existing menu items: " + error.message);
    }
}

function parseMenuDelimited(text, delimiter) {
    const rows = [];
    let row = [], cell = "", quoted = false;
    const source = String(text || "").replace(/^\uFEFF/, "");
    for (let index = 0; index < source.length; index += 1) {
        const char = source[index];
        if (char === '"') {
            if (quoted && source[index + 1] === '"') { cell += '"'; index += 1; }
            else quoted = !quoted;
        } else if (char === delimiter && !quoted) {
            row.push(cell); cell = "";
        } else if ((char === "\n" || char === "\r") && !quoted) {
            if (char === "\r" && source[index + 1] === "\n") index += 1;
            row.push(cell); cell = "";
            if (row.some(value => String(value).trim())) rows.push(row);
            row = [];
        } else cell += char;
    }
    row.push(cell);
    if (row.some(value => String(value).trim())) rows.push(row);
    return rows;
}

function normalizeZipPath(value) {
    const stack = [];
    for (const part of String(value).replace(/^\//, "").split("/")) {
        if (!part || part === ".") continue;
        if (part === "..") stack.pop();
        else stack.push(part);
    }
    return stack.join("/");
}

async function readXlsxZip(file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const minEOCD = Math.max(0, bytes.length - 65558);
    let endRecord = -1;
    for (let offset = bytes.length - 22; offset >= minEOCD; offset -= 1) {
        if (view.getUint32(offset, true) === 0x06054b50) { endRecord = offset; break; }
    }
    if (endRecord < 0) throw new Error("This file is not a supported .xlsx workbook.");
    const entryCount = view.getUint16(endRecord + 10, true);
    let cursor = view.getUint32(endRecord + 16, true);
    const entries = new Map();
    const decoder = new TextDecoder("utf-8");
    for (let index = 0; index < entryCount; index += 1) {
        if (view.getUint32(cursor, true) !== 0x02014b50) throw new Error("The workbook has an invalid ZIP directory.");
        const method = view.getUint16(cursor + 10, true);
        const compressedSize = view.getUint32(cursor + 20, true);
        const nameLength = view.getUint16(cursor + 28, true);
        const extraLength = view.getUint16(cursor + 30, true);
        const commentLength = view.getUint16(cursor + 32, true);
        const localOffset = view.getUint32(cursor + 42, true);
        const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
        if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error("The workbook contains an invalid file entry.");
        const dataOffset = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
        const compressed = bytes.slice(dataOffset, dataOffset + compressedSize);
        let content;
        if (method === 0) content = compressed;
        else if (method === 8 && window.DecompressionStream) {
            content = new Uint8Array(await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer());
        } else throw new Error("This browser cannot read the workbook compression format.");
        entries.set(name, decoder.decode(content));
        cursor += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
}

async function parseMenuXlsx(file) {
    const entries = await readXlsxZip(file);
    const parseXML = source => {
        if (!source) return null;
        const xml = new DOMParser().parseFromString(source, "application/xml");
        if (xml.querySelector("parsererror")) throw new Error("The Excel workbook contains invalid XML.");
        return xml;
    };
    const sharedXML = parseXML(entries.get("xl/sharedStrings.xml"));
    const shared = sharedXML ? [...sharedXML.getElementsByTagName("si")].map(item => item.textContent || "") : [];
    const workbook = parseXML(entries.get("xl/workbook.xml"));
    const firstSheet = workbook?.getElementsByTagName("sheet")[0];
    let sheetPath = "xl/worksheets/sheet1.xml";
    if (firstSheet) {
        const relationId = firstSheet.getAttribute("r:id");
        const rels = parseXML(entries.get("xl/_rels/workbook.xml.rels"));
        const rel = rels && [...rels.getElementsByTagName("Relationship")].find(item => item.getAttribute("Id") === relationId);
        if (rel?.getAttribute("Target")) {
            const target = rel.getAttribute("Target");
            sheetPath = normalizeZipPath(target.startsWith("/") || target.startsWith("xl/") ? target : `xl/${target}`);
        }
    }
    const sheet = parseXML(entries.get(sheetPath));
    if (!sheet) throw new Error("The workbook has no readable first worksheet.");
    const columnIndex = ref => {
        const letters = String(ref || "").match(/^[A-Z]+/i)?.[0]?.toUpperCase() || "A";
        let value = 0;
        for (const letter of letters) value = value * 26 + letter.charCodeAt(0) - 64;
        return value - 1;
    };
    return [...sheet.getElementsByTagName("row")].map(rowNode => {
        const row = [];
        for (const cell of rowNode.getElementsByTagName("c")) {
            const type = cell.getAttribute("t");
            const valueNode = cell.getElementsByTagName("v")[0];
            let value = valueNode?.textContent || "";
            if (type === "s") value = shared[Number(value)] ?? "";
            else if (type === "inlineStr") value = cell.getElementsByTagName("is")[0]?.textContent || "";
            else if (type === "b") value = value === "1" ? "TRUE" : "FALSE";
            row[columnIndex(cell.getAttribute("r"))] = value;
        }
        return row;
    }).filter(row => row.some(value => String(value || "").trim()));
}

function mapMenuImportRows(matrix) {
    if (!Array.isArray(matrix) || matrix.length < 2) throw new Error("The sheet needs a header row and at least one item row.");
    const normalize = text => String(text || "").toLocaleLowerCase().replace(/[^a-z0-9]/g, "");
    const headers = matrix[0].map(normalize);
    const findColumn = (...names) => headers.findIndex(header => names.map(normalize).includes(header));
    const columns = {
        name: findColumn("Item Name", "Name", "Item", "Product Name"),
        sku: findColumn("SKU", "SKU Code", "Product SKU"),
        description: findColumn("Description", "Item Description", "Product Description"),
        category: findColumn("Category", "Menu Category"),
        price: findColumn("Price", "Base Price", "Selling Price"),
        available: findColumn("Available", "Availability", "Active"),
        nature: findColumn("Nature", "Item Nature"),
        unit: findColumn("Unit", "UOM"),
        taxRate: findColumn("Tax Rate", "GST Rate", "Tax"),
        taxMode: findColumn("Tax Mode"),
        options: findColumn("Item Options", "Options", "Option Sets", "Add-ons", "Addons"),
        tags: findColumn("Item Tags", "Tags"),
        variants: findColumn("Variants / Sizes", "Variants/Sizes", "Variants", "Sizes")
    };
    const channelPriceColumns=POS_CHANNELS.map(channel=>({key:channel.key,column:findColumn(`${channel.label} Price`,`${channel.key} Price`,channel.key==="online"?"Online Price":"")}));
    const salesChannelsColumn=findColumn("Sale Channels","Sales Channels","Available Channels");
    if (columns.name < 0 || columns.category < 0 || columns.price < 0) throw new Error("The sheet must include Item Name, Category and Price columns.");
    const valueAt = (row, column) => column < 0 ? "" : String(row[column] ?? "").trim();
    const optionalNumber = (row, column) => {
        const raw = valueAt(row, column);
        return raw === "" ? null : Number(raw);
    };
    return matrix.slice(1).map((row, index) => {
        const name = valueAt(row, columns.name);
        const sku = valueAt(row, columns.sku);
        const category = valueAt(row, columns.category);
        const price = optionalNumber(row, columns.price);
        const invalidSku = sku && (sku.length > 80 || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(sku));
        let reason = !name ? "Item name is missing." : !category ? "Category is missing." : !Number.isFinite(price) || price < 0 ? "Price must be a non-negative number." : invalidSku ? "SKU must be up to 80 characters and use letters, numbers, dots, underscores, slashes or hyphens." : "";
        const channelPrices = {};
        for (const {key,column} of channelPriceColumns) {
            const amount = optionalNumber(row, column);
            if (amount !== null && Number.isFinite(amount) && amount >= 0) channelPrices[key] = amount;
        }
        const rawSalesChannels=valueAt(row,salesChannelsColumn);
        const salesChannels=rawSalesChannels?rawSalesChannels.split(/[;,|]/).map(value=>value.trim()).filter(Boolean).map(value=>POS_CHANNELS.find(channel=>channel.key===value||channel.label.toLocaleLowerCase()===value.toLocaleLowerCase())?.key||value):null;
        const unknownSalesChannels=salesChannels?.filter(key=>!POS_CHANNELS.some(channel=>channel.key===key))||[];
        if(!reason&&unknownSalesChannels.length)reason=`Unknown sale channel: ${unknownSalesChannels.join(", ")}.`;
        const rawTax = optionalNumber(row, columns.taxRate);
        const rawAvailable = valueAt(row, columns.available).toLocaleLowerCase();
        const rawNature = valueAt(row, columns.nature);
        const rawTaxMode = valueAt(row, columns.taxMode).toLocaleLowerCase();
        const rawOptions=valueAt(row,columns.options),rawTags=valueAt(row,columns.tags),rawVariants=valueAt(row,columns.variants);
        let optionSetIds, tags, variants;
        if(rawOptions){
            if(/^clear$/i.test(rawOptions))optionSetIds=[];
            else{
                const byName=new Map(menuOptionSets.map(set=>[String(set.name||"").trim().toLocaleLowerCase(),set]));
                const names=rawOptions.split(";").map(value=>value.trim()).filter(Boolean);
                const matched=names.map(name=>byName.get(name.toLocaleLowerCase()));
                const unknown=names.filter((_,optionIndex)=>!matched[optionIndex]);
                if(!reason&&unknown.length)reason=`Unknown saved option set${unknown.length===1?'':'s'}: ${unknown.join(", ")}.`;
                else if(!reason&&new Set(names.map(name=>name.toLocaleLowerCase())).size!==names.length)reason="An item option set is listed more than once.";
                else if(!reason)optionSetIds=matched.map(set=>String(set.id));
            }
        }
        if(rawTags){
            tags=/^clear$/i.test(rawTags)?[]:rawTags.split(";").map(value=>value.trim()).filter(Boolean);
            if(!reason&&tags.length>12)reason="An item can have up to 12 tags.";
        }
        if(rawVariants){
            if(/^clear$/i.test(rawVariants))variants=[];
            else{
                const entries=rawVariants.split(";").map(value=>value.trim()).filter(Boolean);
                variants=[];
                for(const entry of entries){
                    const [variantName,rawPrice,variantUnit,variantSku,...extra]=entry.split("|").map(value=>value.trim());
                    const variantPrice=rawPrice===""?NaN:Number(rawPrice);
                    if(!variantName||!Number.isFinite(variantPrice)||variantPrice<0||extra.length|| (variantSku&&(!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/.test(variantSku)))){
                        if(!reason)reason=`Invalid variant “${entry}”. Use Name|Price|Unit|SKU for each variant.`;
                        break;
                    }
                    variants.push({name:variantName,price:variantPrice,unit:variantUnit||valueAt(row,columns.unit)||"ea",sku:variantSku||null});
                }
                if(!reason&&variants.length>50)reason="An item can have up to 50 variants in one import row.";
                if(!reason&&new Set(variants.map(variant=>variant.name.toLocaleLowerCase())).size!==variants.length)reason="Variant names must be unique for each item.";
            }
        }
        return {
            rowNumber: index + 2, name, sku, description: valueAt(row, columns.description), category, price,
            channelPrices, salesChannels, optionSetIds, tags, variants,
            available: rawAvailable === "" ? null : !["false", "no", "0", "inactive", "disabled"].includes(rawAvailable),
            nature: ["goods", "service"].includes(rawNature.toLocaleLowerCase()) ? rawNature[0].toUpperCase() + rawNature.slice(1).toLowerCase() : null,
            unit: valueAt(row, columns.unit) || null,
            taxRate: rawTax === null ? null : Number.isFinite(rawTax) && rawTax >= 0 && rawTax <= 100 ? rawTax : null,
            taxMode: ["inclusive", "exclusive"].includes(rawTaxMode) ? rawTaxMode : null,
            error: reason || (rawTax !== null && (!Number.isFinite(rawTax) || rawTax < 0 || rawTax > 100) ? "Tax rate must be between 0 and 100." : "")
        };
    }).filter(item => item.name || item.category || item.price !== null);
}

async function readMenuImportFile(file) {
    const status = document.getElementById("menuImportStatus");
    const preview = document.getElementById("menuImportPreview");
    const submit = document.getElementById("menuImportSubmit");
    if (!file || !status || !preview || !submit) return;
    menuImportRows = [];
    submit.disabled = true;
    document.getElementById("menuImportFileName").textContent = file.name;
    status.textContent = "Reading spreadsheet…";
    preview.innerHTML = "";
    try {
        const extension = file.name.split(".").pop().toLocaleLowerCase();
        const matrix = extension === "xlsx"
            ? await parseMenuXlsx(file)
            : parseMenuDelimited(await file.text(), extension === "tsv" ? "\t" : ",");
        await loadMenuOptionSets();
        menuImportRows = mapMenuImportRows(matrix);
        const valid = menuImportRows.filter(row => !row.error);
        const invalid = menuImportRows.length - valid.length;
        const limited = menuImportRows.length > 500;
        status.textContent = `${menuImportRows.length} item row${menuImportRows.length === 1 ? "" : "s"} found · ${valid.length} ready${invalid ? ` · ${invalid} with errors` : ""}${limited ? " · Split this file into batches of 500 or fewer" : ""}. Blank optional cells keep matching item values; use saved option set names, semicolon-separated tags, and variants as Name|Price|Unit|SKU (separate variants with semicolons). Enter CLEAR to remove options, tags or variants.`;
        const sample = menuImportRows.slice(0, 8);
        preview.innerHTML = sample.length ? `<div class="table-container"><table><thead><tr><th>Item</th><th>SKU</th><th>Category</th><th>Price</th><th>Options</th><th>Tags</th><th>Variants</th><th>Check</th></tr></thead><tbody>${sample.map(row => `<tr><td>${esc(row.name || "-")}</td><td>${esc(row.sku || "Auto")}</td><td>${esc(row.category || "-")}</td><td>${Number.isFinite(row.price) ? money(row.price) : "-"}</td><td>${esc((row.optionSetIds||[]).map(id=>menuOptionSets.find(set=>String(set.id)===String(id))?.name).filter(Boolean).join("; ")||"-")}</td><td>${esc((row.tags||[]).join("; ")||"-")}</td><td>${esc((row.variants||[]).map(variant=>variant.name).join("; ")||"-")}</td><td>${row.error ? `<span class="menu-import-error">${esc(row.error)}</span>` : "Ready"}</td></tr>`).join("")}</tbody></table></div>${menuImportRows.length > sample.length ? `<small>Showing 8 of ${menuImportRows.length} rows.</small>` : ""}` : '<p class="access-muted">No menu rows found.</p>';
        submit.disabled = !valid.length || limited;
    } catch (error) {
        menuImportRows = [];
        status.textContent = error.message || "Unable to read this file.";
    }
}

async function submitMenuSpreadsheet() {
    const valid = menuImportRows.filter(row => !row.error);
    if (!valid.length || valid.length > 500) return;
    const button = document.getElementById("menuImportSubmit");
    const status = document.getElementById("menuImportStatus");
    button.disabled = true;
    button.textContent = "Importing…";
    try {
        const mode = document.getElementById("menuImportMode")?.value || "upsert";
        const result = await api("/menu/import", { method: "POST", body: JSON.stringify({ items: valid, mode }) });
        const warnings = Array.isArray(result.warnings) ? result.warnings.length : 0;
        status.textContent = `${result.imported || 0} new items added · ${result.updated || 0} existing items updated · ${result.categoriesCreated || 0} new categor${result.categoriesCreated === 1 ? "y" : "ies"}${result.skipped?.length ? ` · ${result.skipped.length} rows skipped` : ""}${warnings ? ` · ${warnings} KOT station warning${warnings === 1 ? "" : "s"}` : ""}.`;
        await Promise.all([loadMenuManagement(), loadMenu(), loadMenuCategories()]);
        button.textContent = "Done";
        setTimeout(closeMenuImportModal, 900);
    } catch (error) {
        status.textContent = "Import failed: " + error.message;
        button.textContent = "Try import again";
        button.disabled = false;
    }
}

// ==========================================
// ACCESS MANAGEMENT

// ==========================================

const ACCESS_MODULES = [
    { key: "dashboard", label: "Dashboard" },
    { key: "orders", label: "Orders" },
    { key: "new_order", label: "New Orders" },
    { key: "reservations", label: "Reservations" },
    { key: "tables", label: "Tables" },
    { key: "kitchen", label: "Kitchen / KOT" },
    { key: "kot_groups", label: "KOT Groups" },
    { key: "menu", label: "Menu" },
    { key: "customers", label: "Customers" },
    { key: "payments", label: "Payments" },
    { key: "reports", label: "Reports" },
    { key: "settings", label: "Settings" },
    { key: "access", label: "Access" },
    { key: "expenses", label: "Expenses" },
    { key: "loyalty", label: "Loyalty" },
    { key: "marketing", label: "Marketing" },
    { key: "advanced_reports", label: "Advanced Reports" },
    { key: "printer", label: "Printer" }
];

const ACCESS_ACTIONS = ["view", "create", "edit", "delete", "export", "print"];

// Independent POS capabilities requested for access profiles; these are not
// aliases for the module/action permissions above.
const ACCESS_FEATURE_PERMISSIONS = [
    ["allow_edit_delete_customer_note", "Allow to edit/delete customer note", "Customers"],
    ["apply_discount", "Apply Discount", "Billing"],
    ["apply_non_chargeable_sales", "Apply Non Chargeable Sales", "Billing"],
    ["back_order_feature", "Back Order Feature", "Orders"],
    ["block_unblock_customer", "Block/Unblock Customer", "Customers"],
    ["cancel_sale", "Cancel Sale", "Orders"],
    ["cash_management", "Cash Management", "Payments"],
    ["cash_register", "Cash Register", "Payments"],
    ["close_order_with_balance_amount", "Close Order With Balance Amount", "Payments"],
    ["close_open_orders_after_end_of_business_day", "Close the open orders post the end of business day", "Orders"],
    ["create_new_order", "Create New Order", "Orders"],
    ["create_non_chargeable_sales", "Create Non Chargeable Sales", "Billing"],
    ["create_orders_on_reserved_table", "Create orders on Reserved Table", "Orders"],
    ["disable_payment_save", "Disable Payment Save’", "Payments"],
    ["edit_charge", "Edit Charge", "Billing"],
    ["edit_charge_after_bill_print", "Edit Charge after Bill print", "Billing"],
    ["edit_coupons_offers_after_bill_print", "Edit Coupons/offers after Bill print", "Billing"],
    ["edit_customer_after_bill_print", "Edit Customer after Bill print", "Customers"],
    ["edit_order_after_bill_print", "Edit Order after Bill print", "Orders"],
    ["edit_service_ticket", "Edit Service Ticket", "Orders"],
    ["edit_online_orders_uneditable_sale_items", "Edit online order's uneditable sale items", "Orders"],
    ["edit_order_after_print", "Edit order after print", "Orders"],
    ["manage_printers", "Manage Printers", "Printing"],
    ["manage_rista_cards", "Manage Rista Cards", "Customers"],
    ["manage_sold_out_items", "Manage Sold Out Items", "Menu"],
    ["manage_weighing_scale", "Manage Weighing Scale", "Menu"],
    ["manual_close_of_day", "Manual Close of Day", "Orders"],
    ["mark_out_of_stock", "Mark Out of Stock", "Menu"],
    ["modify_prepaid_balance", "Modify Prepaid Balance", "Customers"],
    ["open_order_printing", "Open order printing", "Printing"],
    ["order_reprint", "Order Reprint", "Printing"],
    ["override_batch_selection_in_pos", "Override Batch Selection in POS", "Menu"],
    ["override_discount", "Override Discount", "Billing"],
    ["override_charge", "Override Charge", "Billing"],
    ["pos_preferences", "Pos Preferences", "Settings"],
    ["record_payment_and_settle_bill", "Record payment and settle bill", "Payments"],
    ["record_payment_and_settle_order", "Record payment and settle order", "Payments"],
    ["reprint_kots", "Reprint KOTs", "Printing"],
    ["reprint_invoice_after_settlement", "Reprint invoice After Settlement", "Printing"],
    ["restrict_delivery_status_update", "Restrict delivery status update", "Orders"],
    ["restrict_manual_batch_verification", "Restrict manual batch verification", "Menu"],
    ["return_sale", "Return Sale", "Orders"],
    ["save_or_hold_an_order", "Save or Hold an order", "Orders"],
    ["send_digital_bill", "Send Digital Bill", "Printing"],
    ["split_bill", "Split Bill", "Payments"],
    ["transfer_items_after_bill_print", "Transfer Items In Order After Bill Print", "Orders"],
    ["transfer_items_before_bill_print", "Transfer Items In Order Before Bill Print", "Orders"],
    ["uncancel_sale", "Uncancel Sale", "Orders"],
    ["unvoid_sale", "Unvoid Sale", "Orders"],
    ["update_closed_orders", "Update Closed Orders", "Orders"],
    ["view_closed_orders", "View Closed Orders", "Orders"],
    ["void_sale", "Void Sale", "Orders"]
];

function accessFeaturePermissionKey(featureKey) {
    return "pos_feature." + featureKey;
}

function accessPermissionKey(moduleKey, action) {
    return moduleKey + "." + action;
}

function defaultAccessPermissions() {
    const permissions = {};
    ACCESS_MODULES.forEach(function(mod) {
        ACCESS_ACTIONS.forEach(function(action) {
            permissions[accessPermissionKey(mod.key, action)] = false;
        });
    });
    permissions["orders.edit_open"] = true;
    permissions["orders.print_open"] = true;
    permissions["orders.edit_after_print"] = true;
    permissions["orders.edit_closed"] = false;
    permissions["orders.cancel_closed"] = false;
    permissions["dashboard.view"] = true;
    ACCESS_FEATURE_PERMISSIONS.forEach(function(feature) {
        permissions[accessFeaturePermissionKey(feature[0])] = false;
    });
    return permissions;
}

function normalizeAccessPermissions(permissions) {
    const result = defaultAccessPermissions();
    if (permissions && typeof permissions === "object") {
        Object.keys(result).forEach(function(key) {
            if (permissions[key] !== undefined) result[key] = isPermissionEnabled(permissions[key]);
        });
    }
    if (permissions && permissions["orders.edit_closed"] !== undefined) result["orders.edit_closed"] = Boolean(permissions["orders.edit_closed"]);
    return result;
}

function profileBadge(profile) {
    return `<span class="access-profile-badge">${esc(profile?.name || "Unassigned")}</span>`;
}

async function loadAccess() {
    try {
        const result = await api("/access");
        accessUsers = Array.isArray(result.users) ? result.users : [];
        accessProfiles = Array.isArray(result.profiles) ? result.profiles : [];
        accessCanManageProfiles = result.canManageProfiles === true;
        accessCanCreateProfiles = result.canCreateProfiles === true;
        const profilesTab=document.getElementById("accessProfilesTab");
        const addProfileButton=document.querySelector("#accessProfilesPanel .access-toolbar .big-btn");
        if(profilesTab)profilesTab.hidden=!accessCanManageProfiles;
        if(addProfileButton)addProfileButton.hidden=!accessCanCreateProfiles;
        const scopeNote=document.getElementById("accessProfilesScopeNote");
        const roleName=String(result.currentProfileName||"").trim().toLocaleLowerCase();
        if(scopeNote){
            scopeNote.textContent=roleName==="admin"
                ? "You can view and change Manager and Cashier permissions."
                : roleName==="manager"
                    ? "You can view and change Cashier permissions."
                    : roleName==="slash ops"
                        ? "Manage access permissions across the business roles."
                        : "You can manage access profiles below your role.";
        }
        renderAccessUsers();
        renderAccessProfiles();
        populateAccessProfileSelect();
    } catch (error) {
        console.error("Access module failed:", error);
        alert("Failed to load Access module: " + error.message);
    }
}

function showAccessTab(tab) {
    const usersPanel = document.getElementById("accessUsersPanel");
    const profilesPanel = document.getElementById("accessProfilesPanel");
    const usersTab = document.getElementById("accessUsersTab");
    const profilesTab = document.getElementById("accessProfilesTab");
    const users = tab === "users" || !accessCanManageProfiles;
    if (usersPanel) usersPanel.style.display = users ? "block" : "none";
    if (profilesPanel) profilesPanel.style.display = users ? "none" : "block";
    if (usersTab) usersTab.classList.toggle("active", users);
    if (profilesTab) profilesTab.classList.toggle("active", !users);
}

function renderAccessUsers() {
    const body = document.getElementById("accessUsersBody");
    if (!body) return;
    body.innerHTML = "";
    if (!accessUsers.length) {
        body.innerHTML = '<tr><td colspan="7">No users found.</td></tr>';
        return;
    }
    accessUsers.forEach(function(user) {
        const tr = document.createElement("tr");
        const profileName = user.profile_name || "Unassigned";
        tr.innerHTML = `
            <td>${user.id}</td>
            <td>${esc(user.display_name)}</td>
            <td>${esc(user.username)}</td>
            <td>${profileBadge({name: profileName})}</td>
            <td><span class="access-status ${user.active ? "active" : "inactive"}">${user.active ? "Active" : "Inactive"}</span>${user.is_blocked ? '<br><span class="access-status blocked">Sign-in blocked</span>' : ""}</td>
            <td>${user.created_at ? formatPOSDateTime(user.created_at) : "-"}</td>
            <td>
                ${user.can_manage ? `
                <button onclick="editAccessUser(${user.id})">✏️ Edit</button>
                <button onclick="toggleAccessUser(${user.id}, ${user.active ? "false" : "true"})">${user.active ? "⏸️ Disable" : "▶️ Enable"}</button>
                <button onclick="toggleAccessUserBlock(${user.id}, ${user.is_blocked ? "false" : "true"})">${user.is_blocked ? "🔓 Unblock sign-in" : "🔒 Block sign-in"}</button>
                <button onclick="deleteAccessUser(${user.id})">🗑️ Delete</button>
                ` : '<span class="access-muted">You cannot manage users at your level or above.</span>'}
            </td>
        `;
        body.appendChild(tr);
    });
}

function renderAccessProfiles() {
    const container = document.getElementById("accessProfilesContainer");
    if (!container) return;
    container.innerHTML = "";
    if (!accessProfiles.length) {
        container.innerHTML = '<div class="settings-card">No access profiles found.</div>';
        return;
    }
    accessProfiles.forEach(function(profile) {
        const permissions = normalizeAccessPermissions(profile.permissions);
        const enabled = Object.keys(permissions).filter(k => permissions[k]).length;
        const card = document.createElement("div");
        card.className = "settings-card access-profile-card";
        card.innerHTML = `
            <div class="access-profile-card-head">
                <div>
                    <h3>${esc(profile.name)}</h3>
                    <p>${esc(profile.description || "")}</p>
                </div>
                <span class="access-count">${enabled} permissions</span>
            </div>
            <div class="access-summary-grid">
                ${ACCESS_MODULES.map(function(mod) {
                    const count = ACCESS_ACTIONS.filter(function(action) {
                        return Boolean(permissions[accessPermissionKey(mod.key, action)]);
                    }).length;
                    return `<div class="access-summary-item"><strong>${esc(mod.label)}</strong><span>${count}/${ACCESS_ACTIONS.length}</span></div>`;
                }).join("")}
            </div>
            ${profile.can_edit === true ? `<div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap;">
                <button onclick="editAccessProfile(${profile.id})">✏️ Edit</button>
                ${profile.can_delete === true ? `<button onclick="deleteAccessProfile(${profile.id})">🗑️ Delete</button>` : ""}
            </div>` : ''}
        `;
        container.appendChild(card);
    });
}

function populateAccessProfileSelect(selectedId) {
    const select = document.getElementById("accessUserProfile");
    if (!select) return;
    const available=accessProfiles.filter(profile=>profile.can_assign===true);
    select.innerHTML = '<option value="">-- Choose access profile --</option>' + available.map(function(profile) {
        return `<option value="${profile.id}">${esc(profile.name)}</option>`;
    }).join("");
    if (selectedId !== undefined && selectedId !== null) select.value = String(selectedId);
}

function openAccessUserModal(user) {
    editingAccessUserId = user?.id || null;
    document.getElementById("accessUserModalTitle").textContent = editingAccessUserId ? "Edit User" : "Add User";
    document.getElementById("accessUserId").value = editingAccessUserId || "";
    document.getElementById("accessUserName").value = user?.display_name || "";
    document.getElementById("accessUsername").value = user?.username || "";
    document.getElementById("accessUserPassword").value = "";
    document.getElementById("accessUserActive").value = user?.active === false ? "false" : "true";
    populateAccessProfileSelect(user?.profile_id ?? "");
    document.getElementById("accessUserModal").style.display = "flex";
}

function closeAccessUserModal() {
    const modal = document.getElementById("accessUserModal");
    if (modal) modal.style.display = "none";
    editingAccessUserId = null;
}

async function saveAccessUser() {
    const displayName = document.getElementById("accessUserName").value.trim();
    const username = document.getElementById("accessUsername").value.trim();
    const profileIdValue = document.getElementById("accessUserProfile").value;
    const active = document.getElementById("accessUserActive").value === "true";
    const password = document.getElementById("accessUserPassword")?.value || "";
    if (!displayName || !username) return alert("Display name and username are required.");
    if (!editingAccessUserId && password.length < 6) return alert("Password must be at least 6 characters.");
    if (editingAccessUserId && password && password.length < 6) return alert("Password must be at least 6 characters.");
    try {
        const payload = {
            displayName,
            username,
            password,
            profileId: profileIdValue ? Number(profileIdValue) : null,
            active
        };
        if (editingAccessUserId) {
            await api(`/access/users/${editingAccessUserId}`, { method: "PUT", body: JSON.stringify(payload) });
        } else {
            await api("/access/users", { method: "POST", body: JSON.stringify(payload) });
        }
        closeAccessUserModal();
        await loadAccess();
    } catch (error) {
        alert(error.message);
    }
}

function editAccessUser(id) {
    const user = accessUsers.find(u => Number(u.id) === Number(id));
    if (user) openAccessUserModal(user);
}

async function toggleAccessUser(id, active) {
    try {
        await api(`/access/users/${id}`, { method: "PUT", body: JSON.stringify({ active: active === true || active === "true" }) });
        await loadAccess();
    } catch (error) {
        alert(error.message);
    }
}

async function toggleAccessUserBlock(id, blocked) {
    const nextBlocked = blocked === true || blocked === "true";
    try {
        await api(`/access/users/${id}/block`, { method: "PATCH", body: JSON.stringify({ blocked: nextBlocked }) });
        await loadAccess();
        showProfileToast(nextBlocked ? "User sign-in blocked." : "User sign-in unblocked.", true);
    } catch (error) {
        showProfileToast(error.message || "Could not update the user sign-in block.", true);
    }
}

async function deleteAccessUser(id) {
    if (!confirm("Delete this user?")) return;
    try {
        await api(`/access/users/${id}`, { method: "DELETE" });
        await loadAccess();
    } catch (error) {
        alert(error.message);
    }
}

function buildAccessPermissionEditor(permissions) {
    const container = document.getElementById("accessPermissionsEditor");
    if (!container) return;
    const normalized = normalizeAccessPermissions(permissions);
    container.innerHTML = ACCESS_MODULES.map(function(mod) {
        return `
            <div class="access-permission-row">
                <div class="access-module-name">${esc(mod.label)}</div>
                ${ACCESS_ACTIONS.map(function(action) {
                    const id = "perm_" + mod.key + "_" + action;
                    return `<label class="access-check"><input type="checkbox" id="${id}" data-permission-key="${accessPermissionKey(mod.key, action)}" ${normalized[accessPermissionKey(mod.key, action)] ? "checked" : ""}><span></span></label>`;
                }).join("")}
            </div>
        `;
    }).join("");
    const orderControls = document.getElementById("accessOrderPermissionEditor");
    if (orderControls) {
        const controls = [
            ["orders.edit_open", "Edit open orders"],
            ["orders.print_open", "Print open orders"],
            ["orders.edit_after_print", "Edit a bill after it has been printed"],
            ["orders.edit_closed", "Edit a closed bill"],
            ["orders.cancel_closed", "Cancel a closed order"]
        ];
        orderControls.innerHTML = controls.map(([key, label]) => `<label class="order-permission-check"><input type="checkbox" data-permission-key="${key}" ${normalized[key] ? "checked" : ""}><span>${label}</span></label>`).join("");
    }
    const featureControls = document.getElementById("accessFeaturePermissionEditor");
    if (featureControls) {
        const groups = [...new Set(ACCESS_FEATURE_PERMISSIONS.map(feature => feature[2]))];
        featureControls.innerHTML = groups.map(group => `
            <section class="access-feature-group">
                <h4>${esc(group)}</h4>
                <div class="access-feature-grid">
                    ${ACCESS_FEATURE_PERMISSIONS.filter(feature => feature[2] === group).map(feature => {
                        const key = accessFeaturePermissionKey(feature[0]);
                        const checked = normalized[key] === true;
                        return `<label class="access-feature-row"><span class="access-feature-name">${esc(feature[1])}</span><input type="checkbox" data-permission-key="${key}" aria-label="${esc(feature[1])}" ${checked ? "checked" : ""}><span class="access-feature-state" aria-hidden="true"></span></label>`;
                    }).join("")}
                </div>
            </section>
        `).join("");
    }
}

function readAccessPermissionEditor() {
    const permissions = defaultAccessPermissions();
    document.querySelectorAll("#accessPermissionsEditor input[data-permission-key]").forEach(function(input) {
        permissions[input.dataset.permissionKey] = input.checked;
    });
    document.querySelectorAll("#accessOrderPermissionEditor input[data-permission-key]").forEach(function(input) {
        permissions[input.dataset.permissionKey] = input.checked;
    });
    document.querySelectorAll("#accessFeaturePermissionEditor input[data-permission-key]").forEach(function(input) {
        permissions[input.dataset.permissionKey] = input.checked;
    });
    return permissions;
}

function openAccessProfileModal(profile) {
    if (profile && profile.can_edit !== true) return;
    if (!profile && !accessCanCreateProfiles) return;
    editingAccessProfileId = profile?.id || null;
    document.getElementById("accessProfileModalTitle").textContent = editingAccessProfileId ? "Edit Access Profile" : "Add Access Profile";
    document.getElementById("accessProfileId").value = editingAccessProfileId || "";
    const nameInput = document.getElementById("accessProfileName");
    const descriptionInput = document.getElementById("accessProfileDescription");
    const identityNote = document.getElementById("accessProfileIdentityNote");
    nameInput.value = profile?.name || "";
    descriptionInput.value = profile?.description || "";
    const identityLocked = Boolean(profile) && profile.is_built_in === true;
    nameInput.readOnly = identityLocked || !accessCanCreateProfiles;
    descriptionInput.readOnly = identityLocked || !accessCanCreateProfiles;
    if (identityNote) identityNote.hidden = !identityLocked;
    buildAccessPermissionEditor(profile?.permissions || defaultAccessPermissions());
    document.getElementById("accessProfileModal").style.display = "flex";
}

function closeAccessProfileModal() {
    const modal = document.getElementById("accessProfileModal");
    if (modal) modal.style.display = "none";
    editingAccessProfileId = null;
}

async function saveAccessProfile() {
    if (editingAccessProfileId) {
        const profile = accessProfiles.find(item => Number(item.id) === Number(editingAccessProfileId));
        if (!profile || profile.can_edit !== true) return;
    } else if (!accessCanCreateProfiles) {
        return;
    }
    const name = document.getElementById("accessProfileName").value.trim();
    const description = document.getElementById("accessProfileDescription").value.trim();
    if (!name) return alert("Profile name is required.");
    try {
        const payload = { name, description, permissions: readAccessPermissionEditor() };
        if (editingAccessProfileId) {
            await api(`/access/profiles/${editingAccessProfileId}`, { method: "PUT", body: JSON.stringify(payload) });
        } else {
            await api("/access/profiles", { method: "POST", body: JSON.stringify(payload) });
        }
        closeAccessProfileModal();
        await loadAccess();
    } catch (error) {
        alert(error.message);
    }
}

function editAccessProfile(id) {
    const profile = accessProfiles.find(p => Number(p.id) === Number(id));
    if (profile?.can_edit === true) openAccessProfileModal(profile);
}

async function deleteAccessProfile(id) {
    const profile = accessProfiles.find(item => Number(item.id) === Number(id));
    if (!profile || profile.can_delete !== true) return;
    if (!confirm("Delete this access profile? Users assigned to it will become unassigned.")) return;
    try {
        await api(`/access/profiles/${id}`, { method: "DELETE" });
        await loadAccess();
    } catch (error) {
        alert(error.message);
    }
}

// ==========================================
// SETTINGS
// ==========================================

function setSettingValue(id, value) {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.type === "checkbox") el.checked = Boolean(value);
    else el.value = value ?? "";
}

function readSettingValue(id) {
    const el = document.getElementById(id);
    if (!el) return null;
    return el.type === "checkbox" ? el.checked : el.value;
}

async function loadBillingAdjustments() {
    try {
        billingAdjustments = normalizeBillingAdjustments(await api("/billing-adjustments"));
        renderBillingAdjustmentSelectors();
    } catch (e) {
        console.warn("Billing adjustments unavailable:", e.message);
        billingAdjustments = [];
        renderBillingAdjustmentSelectors();
    }
}

function normalizeBillingAdjustments(items) {
    return (Array.isArray(items) ? items : []).map(item => ({
        ...item,
        kind: item.kind || item.type || "discount",
        calculation: item.calculation || (item.value_type === "percent" ? "percent" : "fixed"),
        application_level: String(item.application_level || item.applicationLevel || "order").toLowerCase() === "item" ? "item" : "order",
        reason_required: item.reason_required === undefined ? item.reasonRequired !== false : Boolean(item.reason_required),
        applies_to: String(item.applies_to || "all").toLowerCase().replace(/[\s-]+/g, "_")
    }));
}

function renderBillingDiscountReasonOptions(existingReason = "", includeExisting = true) {
    const select = document.getElementById("billingDiscountReason");
    if (!select) return;
    const selected = String(existingReason || select.value || "").trim();
    const reasons = normalizeDiscountReasons(appSettings.discountReasons ?? DEFAULT_DISCOUNT_REASONS);
    if (includeExisting && selected && !reasons.includes(selected)) reasons.unshift(selected);
    select.innerHTML = "<option value=\"\">Select a discount reason</option>" + reasons.map(reason =>
        "<option value=\"" + esc(reason) + "\">" + esc(reason) + "</option>"
    ).join("");
    if ([...select.options].some(option => option.value === selected)) select.value = selected;
}

function validateBillingDiscountReason(breakdown = getBillingBreakdown(), promptType = "save") {
    if (Number(breakdown?.discount || 0) <= 0) return true;
    if (breakdown?.discountReasonRequired !== true) return true;
    const reason = String(breakdown?.discountReason || "").trim();
    const savedReason = String(currentOpenOrderData?.order?.discount_adjustment_name || "").trim();
    const savedDiscount = Number(currentOpenOrderData?.order?.discount || 0);
    const unchangedExistingReason = reason && reason === savedReason && Math.abs(Number(breakdown.discount || 0) - savedDiscount) < 0.01;
    const allowed = normalizeDiscountReasons(appSettings.discountReasons ?? DEFAULT_DISCOUNT_REASONS);
    if (!reason) {
        openBillingDiscountReasonPrompt({ type: promptType });
        return false;
    }
    if (!allowed.includes(reason) && !unchangedExistingReason) {
        openBillingDiscountReasonPrompt({ type: promptType }, "Choose an active discount reason from Settings.");
        return false;
    }
    return true;
}

function renderBillingAdjustmentSelectors() {
    const discount = document.getElementById("billingDiscountSelect");
    const charge = document.getElementById("billingChargeSelect");
    const channel = currentSaleChannelKey();

    const visibleRule = x => {
        if (x.active === false) return false;
        const applies = String(x.applies_to || "all").toLowerCase();
        return applies === "all" || applies === channel;
    };

    if (discount) {
        const selected = discount.value;
        discount.innerHTML = `<option value="">No discount</option>` +
            marketingDeals.filter(deal => deal.active !== false).map(deal => {
                const unavailable = marketingDealUnavailableReason(deal);
                const offer = Number(deal.bundlePrice) > 0
                    ? esc(marketingDealOfferLabel(deal))
                    : String(deal.type || "").trim().toLowerCase() === "discount"
                    ? (deal.valueType === "percentage" ? `${esc(deal.value)}%` : money(deal.value))
                    : esc(deal.type || "Marketing deal");
                const note = unavailable ? ` · ${esc(unavailable)}` : " · Marketing";
                return `<option value="marketing:${esc(deal.id)}" ${unavailable ? "disabled" : ""}>${esc(deal.name)} · ${offer}${note}</option>`;
            }).join("") +
            billingAdjustments.filter(x => x.kind === "discount" && x.application_level !== "item" && visibleRule(x)).map(x =>
                `<option value="${x.id}">${esc(x.name)} · ${x.calculation === "percent" ? esc(x.value) + "%" : money(x.value)}</option>`
            ).join("");
        if ([...discount.options].some(o => o.value === selected)) discount.value = selected;
    }

    if (charge) {
        const selected = charge.value;
        charge.innerHTML = `<option value="">No charge</option>` +
            billingAdjustments.filter(x => x.kind === "charge" && visibleRule(x)).map(x =>
                `<option value="${x.id}">${esc(x.name)} · ${x.calculation === "percent" ? esc(x.value) + "%" : money(x.value)}</option>`
            ).join("");
        if ([...charge.options].some(o => o.value === selected)) charge.value = selected;
    }
    renderBillingDiscountReasonOptions();
    updateBill();
    if (cart.length) updateCart();
}

function availableItemDiscountRules(){
    const channel=currentSaleChannelKey();
    return billingAdjustments.filter(rule=>rule.kind==="discount"&&rule.application_level==="item"&&rule.active!==false&&(String(rule.applies_to||"all")==="all"||String(rule.applies_to||"")===channel));
}

function getCartItemDiscountAmount(item){
    const rule=getSelectedBillingAdjustment(item?.itemDiscountRuleId);
    if(!rule||rule.kind!=="discount"||rule.application_level!=="item")return 0;
    const gross=Number(item.price||0)*Number(item.quantity||0),rate=appSettings.gstCalculationEnabled===false?0:Math.max(0,Number(item.taxRate??appSettings.gstRate??0));
    const net=appSettings.gstCalculationEnabled!==false&&item.taxMode==="inclusive"&&rate?gross/(1+rate/100):gross;
    const amount=rule.calculation==="percent"?net*Math.max(0,Number(rule.value||0))/100:Math.max(0,Number(rule.value||0))*Number(item.quantity||0);
    return Math.round(Math.min(net,amount)*100)/100;
}

function setCartItemDiscount(index,ruleId){
    const item=cart[Number(index)];if(!item)return;
    const previousRuleId=Number(item.itemDiscountRuleId)||null;
    const nextRuleId=Number(ruleId)||null;
    if(previousRuleId===nextRuleId)return;
    const previousReason=String(document.getElementById("billingDiscountReason")?.value||"");
    item.itemDiscountRuleId=nextRuleId;
    const selectedRule=getSelectedBillingAdjustment(nextRuleId);
    const itemRequiresReason=Boolean(nextRuleId&&selectedRule?.reason_required===true&&getCartItemDiscountAmount(item)>0);
    const breakdown=getBillingBreakdown();
    if(itemRequiresReason){
        document.getElementById("billingDiscountReason").value="";
        openBillingDiscountReasonPrompt({type:"item",index:Number(index),previousRuleId,previousReason,ruleName:selectedRule?.name||"item discount"});
    }else if(!breakdown.discountReasonRequired){
        document.getElementById("billingDiscountReason").value="";
    }
    updateCart();
    updateBillingAdjustmentSummary();
}

function billingDiscountPickerRules(){
    const select=document.getElementById("billingDiscountSelect");
    const entries=Array.from(select?.options||[]).filter(option=>option.value).map(option=>{
        const id=option.value;
        const rule=id.startsWith("marketing:")
            ? marketingDeals.find(deal=>String(deal.id)===id.slice("marketing:".length))
            : billingAdjustments.find(item=>String(item.id)===id);
        return {id,rule,name:String(rule?.name||option.textContent||""),disabled:option.disabled,
            description:String(rule?.description||""),label:option.textContent||""};
    });
    const listed=new Set(entries.map(entry=>entry.id));
    for(const rule of billingAdjustments){
        if(rule.kind!=="discount"||rule.active===false||listed.has(String(rule.id)))continue;
        const amount=rule.calculation==="percent"?`${Number(rule.value||0)}%`:money(rule.value);
        const channelName=getSaleChannel(rule.applies_to)?.label||rule.applies_to;
        const scope=rule.application_level==="item"?"Select on individual items":channelName&&channelName!=="all"?"Available on "+channelName:"Unavailable on this sale channel";
        entries.push({id:String(rule.id),rule,name:String(rule.name||"Discount"),disabled:true,
            description:`${amount} · ${scope}`,label:scope,actionLabel:rule.application_level==="item"?"Per item":"Unavailable"});
    }
    return entries;
}

function renderBillingDiscountEditButton(entry) {
    const reason = entry.rule.application_level === "item" ? "Select this discount on an individual item"
        : entry.disabled ? "This discount is unavailable on the order's sale channel"
        : !hasFeaturePermission("override_discount") ? "Override Discount permission is required" : "";
    const title = reason || "Override discount";
    return '<button type="button" class="billing-discount-edit" data-discount-action="edit" data-rule-id="'+esc(entry.id)+'" aria-label="'+esc(title+" · "+entry.name)+'" title="'+esc(title)+'" '+(reason?'disabled':'')+'><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16 12-12 4 4L8 20l-5 1zM14 6l4 4"/></svg></button>';
}

function renderBillingDiscountPicker(){
    const list=document.getElementById("billingDiscountPickerList");
    if(!list)return;
    const selected=document.getElementById("billingDiscountSelect")?.value||"";
    const rules=billingDiscountPickerRules();
    list.innerHTML=rules.length?rules.map(entry=>{
        const active=selected===entry.id;
        const description=entry.description||entry.label.slice(entry.name.length).replace(/^\s*·\s*/,"");
        return '<div class="billing-discount-picker-row'+(active?' is-selected':'')+'">'+
            '<div class="billing-discount-rule-name"><strong>'+esc(entry.name)+'</strong>'+
            (description?'<small>'+esc(description)+'</small>':'')+'</div>'+
            (entry.rule?.kind==="discount"&&!entry.id.startsWith("marketing:")
                ? renderBillingDiscountEditButton(entry)
                : '<span class="billing-discount-picker-spacer" aria-hidden="true"></span>')+
            '<button type="button" class="billing-discount-rule-apply" data-discount-action="apply" data-rule-id="'+esc(entry.id)+'" '+(entry.disabled?'disabled':'')+'>'+
            (entry.disabled?esc(entry.actionLabel||"Unavailable"):(active?'Remove':'Apply'))+'</button></div>';
    }).join(""):'<p class="billing-discount-empty">No discounts or deals configured.</p>';
    if (!hasFeaturePermission("override_discount") && rules.some(entry => entry.rule?.kind === "discount" && !entry.id.startsWith("marketing:") && entry.rule.application_level !== "item" && !entry.disabled)) {
        list.innerHTML = '<p class="billing-discount-edit-note">Override Discount permission is required to edit discount amounts.</p>' + list.innerHTML;
    }
    renderBillingChargePicker();
    const b=getBillingBreakdown();
    const channel=getSaleChannel(currentSaleChannelKey());
    setText("billingDiscountBillChannel",channel?.label||orderType||"Sale channel");
    setText("billingDiscountBillNumber",currentOpenOrderData?.order?.order_number||"Current bill");
    const now=new Date();
    setText("billingDiscountBillDate",now.toLocaleDateString("en-CA",{timeZone:POS_TIME_ZONE})+" | "+formatPOSTime(now));
    setText("billingDiscountBillAmount",money(b.total));
    setText("billingDiscountBillSubtotal",money(b.subtotal));
    setText("billingDiscountBillTax",money(b.gst));
    setText("billingDiscountBillDiscount","\u2212"+money(b.discount));
    setText("billingDiscountBillCharge",money(b.serviceCharge));
    setText("billingDiscountBillRounding",money(b.roundingAdjustment));
    setText("billingDiscountBillTotal",money(b.total));
    [["billingDiscountBillDiscountRow",b.discount],["billingDiscountBillChargeRow",b.serviceCharge],["billingDiscountBillRoundingRow",Math.abs(b.roundingAdjustment)]].forEach(pair=>{
        const row=document.getElementById(pair[0]);if(row)row.hidden=!(pair[1]>0);
    });
    const items=document.getElementById("billingDiscountBillItems");
    if(items)items.innerHTML=cart.length?cart.map(item=>'<div><span>'+esc(item.quantity)+' × '+esc(item.name)+'</span><strong>'+esc(money(Number(item.price||0)*Number(item.quantity||0)))+'</strong></div>').join(""):'<p>No items added.</p>';
}

function renderBillingChargePicker(){
    const list=document.getElementById("billingChargePickerList");
    const select=document.getElementById("billingChargeSelect");
    if(!list||!select)return;
    const options=Array.from(select.options||[]).filter(option=>option.value);
    const visibleIds=new Set(options.map(option=>option.value));
    const entries=options.map(option=>({id:option.value,rule:billingAdjustments.find(rule=>String(rule.id)===option.value),disabled:false}));
    for(const rule of billingAdjustments){
        if(rule.kind==="charge"&&rule.active!==false&&!visibleIds.has(String(rule.id)))
            entries.push({id:String(rule.id),rule,disabled:true});
    }
    list.innerHTML=entries.length?entries.map(entry=>{
        const rule=entry.rule||{}, active=select.value===entry.id;
        const amount=rule.calculation==="percent"?`${Number(rule.value||0)}%`:money(rule.value);
        const description=entry.disabled?`${amount} · Unavailable on this sale channel`:amount;
        return '<div class="billing-discount-picker-row'+(active?' is-selected':'')+'">'+
            '<div class="billing-discount-rule-name"><strong>'+esc(rule.name||"Charge")+'</strong><small>'+esc(description)+'</small></div>'+
            '<span class="billing-discount-picker-spacer" aria-hidden="true"></span>'+
            '<button type="button" class="billing-discount-rule-apply" data-charge-action="apply" data-rule-id="'+esc(entry.id)+'" '+(entry.disabled?'disabled':'')+'>'+
            (entry.disabled?'Unavailable':active?'Remove':'Apply')+'</button></div>';
    }).join(""):'<p class="billing-discount-empty">No charges configured.</p>';
}

function handleBillingChargePickerClick(event){
    const button=event.target.closest("button[data-charge-action]");
    if(!button||button.disabled)return;
    const id=button.dataset.ruleId;
    if(button.dataset.chargeAction==="edit"){
        closeBillingAdjustmentsDialog();
        openBillingAdjustmentModal(Number(id));
        return;
    }
    const select=document.getElementById("billingChargeSelect");
    if(!select||!Array.from(select.options||[]).some(option=>option.value===id&&!option.disabled))return;
    select.value=select.value===id?"":id;
    onBillingChargeRuleChanged();
}

function selectBillingDiscountPickerRule(id,toggle=false){
    const select=document.getElementById("billingDiscountSelect");
    if(!select)return false;
    const option=Array.from(select.options).find(item=>item.value===id);
    if(!option||option.disabled)return false;
    select.value=toggle&&select.value===id?"":id;
    onBillingDiscountRuleChanged();
    return true;
}

function handleBillingDiscountPickerClick(event){
    const button=event.target.closest("button[data-discount-action]");
    if(!button||button.disabled)return;
    const id=button.dataset.ruleId;
    if(button.dataset.discountAction==="apply")selectBillingDiscountPickerRule(id,true);
    else if(button.dataset.discountAction==="edit")openBillingDiscountOverrideEditor(id,button);
}

function openBillingDiscountOverrideEditor(id,trigger){
    if(!hasFeaturePermission("override_discount"))return;
    const rule=getSelectedBillingAdjustment(id);
    const select=document.getElementById("billingDiscountSelect");
    if(!rule||rule.kind!=="discount"||rule.application_level==="item"||!Array.from(select?.options||[]).some(o=>o.value===String(id)&&!o.disabled))return;
    const dialog=document.getElementById("billingDiscountOverrideEditor");
    if(!dialog)return;
    const currentOverride=billingOverrideInputValue("discount");
    const isSelected=select.value===String(id);
    const mode=isSelected&&currentOverride!==""?(billingDiscountOverridePercent?"percent":"fixed"):(rule.calculation==="percent"?"percent":"fixed");
    const value=isSelected&&currentOverride!==""?(billingDiscountOverridePercent?.percent??currentOverride):rule.value;
    billingDiscountOverrideEditorState={id:String(id),mode,trigger};
    document.getElementById("billingDiscountOverrideEditorName").textContent=rule.name||"Discount";
    document.getElementById("billingDiscountOverrideEditorValue").value=String(value??0);
    document.querySelectorAll('input[name="billingDiscountOverrideMode"]').forEach(input=>{input.checked=input.value===mode;});
    document.getElementById("billingDiscountOverrideEditorError").hidden=true;
    dialog.hidden=false;
    updateBillingDiscountOverridePreview();
    document.getElementById("billingDiscountOverrideEditorValue").focus();
}

function billingDiscountOverrideBase(){
    const breakdown=getBillingBreakdown();
    return Math.max(0,Number(breakdown.subtotal||0)-Number(breakdown.itemDiscount||0));
}

function updateBillingDiscountOverridePreview(){
    const state=billingDiscountOverrideEditorState;
    if(!state)return;
    const input=document.getElementById("billingDiscountOverrideEditorValue");
    const value=Number(input.value);
    const base=billingDiscountOverrideBase();
    const amount=state.mode==="percent"?base*value/100:value;
    input.max=state.mode==="percent"?"100":"";
    document.getElementById("billingDiscountOverrideEditorUnit").textContent=state.mode==="percent"?"Percentage (%)":"Amount (₹)";
    document.getElementById("billingDiscountOverrideEditorPreview").textContent=Number.isFinite(amount)&&amount>=0?money(Math.min(base,amount)):"—";
}

function changeBillingDiscountOverrideMode(mode){
    const state=billingDiscountOverrideEditorState;
    if(!state||!["percent","fixed"].includes(mode)||state.mode===mode)return;
    const input=document.getElementById("billingDiscountOverrideEditorValue");
    const value=Number(input.value)||0, base=billingDiscountOverrideBase();
    const amount=state.mode==="percent"?base*value/100:value;
    state.mode=mode;
    input.value=(mode==="percent"?(base?amount/base*100:0):amount).toFixed(2);
    document.getElementById("billingDiscountOverrideEditorError").hidden=true;
    updateBillingDiscountOverridePreview();
}

function closeBillingDiscountOverrideEditor(){
    const state=billingDiscountOverrideEditorState;
    const dialog=document.getElementById("billingDiscountOverrideEditor");
    if(dialog)dialog.hidden=true;
    billingDiscountOverrideEditorState=null;
    if(state){
        const trigger=state.trigger?.isConnected?state.trigger:document.querySelector('button[data-discount-action="edit"][data-rule-id="'+state.id+'"]');
        trigger?.focus();
    }
}

function applyBillingDiscountOverrideEditor(){
    const state=billingDiscountOverrideEditorState;
    if(!state||!hasFeaturePermission("override_discount"))return;
    const select=document.getElementById("billingDiscountSelect");
    const input=document.getElementById("billingDiscountOverride");
    const editor=document.getElementById("billingDiscountOverrideEditorValue");
    const error=document.getElementById("billingDiscountOverrideEditorError");
    const value=Number(editor.value), base=billingDiscountOverrideBase();
    const rule=getSelectedBillingAdjustment(state.id);
    if(!select||!input||!rule||rule.kind!=="discount"||rule.application_level==="item"||!Array.from(select.options).some(o=>o.value===state.id&&!o.disabled))return;
    if(editor.value.trim()===""||!Number.isFinite(value)||value<0||(state.mode==="percent"&&value>100)||(state.mode==="fixed"&&base>0&&value>base)){
        error.textContent=state.mode==="percent"?"Enter a percentage between 0 and 100.":"Enter a non-negative amount within the bill subtotal.";
        error.hidden=false;return;
    }
    const oldId=select.value;
    select.value=state.id;
    billingDiscountOverridePercent=state.mode==="percent"?{ruleId:state.id,percent:value}:null;
    input.value=(state.mode==="percent"?base*value/100:value).toFixed(2);
    if(oldId!==state.id){const reason=document.getElementById("billingDiscountReason");if(reason)reason.value="";}
    onBillingDiscountOverrideChanged();
    closeBillingDiscountOverrideEditor();
}

function updateBillingVoucherButton(){
    const input=document.getElementById("billingDiscountVoucher");
    const button=document.getElementById("billingVoucherApply");
    const message=document.getElementById("billingVoucherMessage");
    if(button)button.disabled=!String(input?.value||"").trim();
    if(message){message.hidden=true;message.textContent="";}
}

function applyBillingVoucher(){
    const input=document.getElementById("billingDiscountVoucher");
    const message=document.getElementById("billingVoucherMessage");
    const value=String(input?.value||"").trim().toLocaleLowerCase();
    if(!value)return;
    const matches=billingDiscountPickerRules().filter(entry=>[entry.name,entry.rule?.code,entry.rule?.voucherCode].some(name=>String(name||"").trim().toLocaleLowerCase()===value));
    const error=matches.length===0?"No matching discount or deal found.":matches.length>1?"Multiple matches found. Choose one from the list.":matches[0].disabled?"This deal is currently unavailable.":"";
    if(error){if(message){message.textContent=error;message.hidden=false;}return;}
    if(selectBillingDiscountPickerRule(matches[0].id)){
        if(input)input.value="";
        updateBillingVoucherButton();
    }
}

function checkoutFromBillingDiscounts(){
    const button=document.getElementById("billingDiscountCheckoutButton");
    if(button?.disabled)return;
    if(!validateBillingDiscountReason(getBillingBreakdown(),"discount-checkout"))return;
    commitBillingDiscountSelectionSnapshot();
    if(tableViewItemEditorState?.mode==="discount")return saveTableViewDiscountEditor(true);
    closeBillingAdjustmentsDialog();
    openPayment();
}

function openBillingAdjustmentsDialog(){
    configureBillingOverrideInputs();
    billingDiscountSelectionSnapshot=readBillingDiscountSelectionSnapshot();
    updateBillingAdjustmentSummary();
    const dialog=document.getElementById("billingAdjustmentsDialog");
    if(dialog)dialog.style.display="flex";
    renderBillingDiscountPicker();updateBillingVoucherButton();
}

function closeBillingAdjustmentsDialog(options={}){
    const tableEdit=tableViewItemEditorState?.mode==="discount"?tableViewItemEditorState:null;
    if(tableEdit?.saving&&!options.keepTableViewDraft)return;
    if(billingDiscountReasonPromptContext)cancelBillingDiscountReasonPrompt();
    document.getElementById("billingAdjustmentsDialog")?.style.setProperty("display","none");
    if(tableEdit&&!options.keepTableViewDraft)restoreTableViewItemEditorDraft();
}

function readBillingDiscountSelectionSnapshot(){
    return {
        discountId:document.getElementById("billingDiscountSelect")?.value||"",
        override:document.getElementById("billingDiscountOverride")?.value||"",
        reason:document.getElementById("billingDiscountReason")?.value||""
    };
}

function commitBillingDiscountSelectionSnapshot(){billingDiscountSelectionSnapshot=readBillingDiscountSelectionSnapshot();}

function onBillingDiscountRuleChanged(){
    billingDiscountOverridePercent=null;
    const previous=billingDiscountSelectionSnapshot||readBillingDiscountSelectionSnapshot();
    const select=document.getElementById("billingDiscountSelect");
    const nextId=select?.value||"";
    const input=document.getElementById("billingDiscountOverride");
    if(input)input.value="";
    updateCart();
    updateBillingAdjustmentSummary();
    const breakdown=getBillingBreakdown();
    const rule=nextId&&!nextId.startsWith("marketing:")?getSelectedBillingAdjustment(nextId):null;
    const selectedRuleRequiresReason=nextId!==previous.discountId&&Number(breakdown.orderDiscount||0)>0&&rule?.reason_required===true;
    if(selectedRuleRequiresReason){
        document.getElementById("billingDiscountReason").value="";
        updateCart();
        updateBillingAdjustmentSummary();
        openBillingDiscountReasonPrompt({type:"order",previous,ruleName:rule?.name||"discount"});
        return;
    }
    if(nextId!==previous.discountId&&!breakdown.discountReasonRequired){
        document.getElementById("billingDiscountReason").value="";
        updateCart();
        updateBillingAdjustmentSummary();
    }
    commitBillingDiscountSelectionSnapshot();
}

function onBillingDiscountOverrideChanged(){
    updateCart();
    updateBillingAdjustmentSummary();
    const breakdown=getBillingBreakdown();
    if(!breakdown.discountReasonRequired){
        document.getElementById("billingDiscountReason").value="";
        updateCart();
        updateBillingAdjustmentSummary();
    }
    commitBillingDiscountSelectionSnapshot();
}

function openBillingDiscountReasonPrompt(context={}, errorMessage=""){
    const prompt=document.getElementById("billingDiscountReasonPrompt");
    const select=document.getElementById("billingDiscountReason");
    if(!prompt||!select)return;
    billingDiscountReasonPromptContext=context||{};
    const existing=context.type==="save"?String(getBillingBreakdown().discountReason||""):"";
    renderBillingDiscountReasonOptions(existing,false);
    select.value=existing;
    const name=String(context.ruleName||"this discount");
    const description=document.getElementById("billingDiscountReasonPromptDescription");
    if(description)description.textContent=`Select why “${name}” is being applied.`;
    const title=document.getElementById("billingDiscountReasonPromptTitle");
    if(title)title.textContent=context.type==="save"?"Discount reason required":"Choose a discount reason";
    const error=document.getElementById("billingDiscountReasonPromptError");
    if(error){error.textContent=errorMessage;error.hidden=!errorMessage;}
    prompt.style.display="flex";
    window.setTimeout(()=>select.focus(),0);
}

function clearBillingDiscountReasonPromptError(){
    const error=document.getElementById("billingDiscountReasonPromptError");
    if(error){error.textContent="";error.hidden=true;}
}

function confirmBillingDiscountReasonPrompt(){
    const reason=String(document.getElementById("billingDiscountReason")?.value||"").trim();
    const allowed=normalizeDiscountReasons(appSettings.discountReasons??DEFAULT_DISCOUNT_REASONS);
    if(!reason||!allowed.includes(reason)){
        const error=document.getElementById("billingDiscountReasonPromptError");
        if(error){error.textContent="Choose a reason from the list to continue.";error.hidden=false;}
        return;
    }
    const context=billingDiscountReasonPromptContext||{};
    billingDiscountReasonPromptContext=null;
    document.getElementById("billingDiscountReasonPrompt").style.display="none";
    updateCart();
    updateBillingAdjustmentSummary();
    commitBillingDiscountSelectionSnapshot();
    if(context.type==="apply"){
        applyBillingAdjustmentsDialog();
    }else if(context.type==="discount-checkout"){
        checkoutFromBillingDiscounts();
    }else if(context.type==="save"){
        showProfileToast("Discount reason saved. Click Save again to continue.");
    }
}

function cancelBillingDiscountReasonPrompt(){
    const context=billingDiscountReasonPromptContext||{};
    billingDiscountReasonPromptContext=null;
    document.getElementById("billingDiscountReasonPrompt")?.style.setProperty("display","none");
    if(context.type==="order"&&context.previous){
        const select=document.getElementById("billingDiscountSelect");
        const override=document.getElementById("billingDiscountOverride");
        if(select)select.value=context.previous.discountId;
        if(override)override.value=context.previous.override;
        const reason=document.getElementById("billingDiscountReason");
        if(reason)reason.value=context.previous.reason;
    }else if(context.type==="item"){
        const item=cart[Number(context.index)];
        if(item)item.itemDiscountRuleId=context.previousRuleId;
        const reason=document.getElementById("billingDiscountReason");
        if(reason)reason.value=context.previousReason;
    }
    updateCart();
    updateBillingAdjustmentSummary();
    commitBillingDiscountSelectionSnapshot();
}

function applyBillingAdjustmentsDialog(){
    const breakdown=getBillingBreakdown();
    if(!validateBillingDiscountReason(breakdown,"apply"))return;
    commitBillingDiscountSelectionSnapshot();
    if(tableViewItemEditorState?.mode==="discount")return saveTableViewDiscountEditor();
    closeBillingAdjustmentsDialog();
}

function clearBillingAdjustmentsDialog(){
    billingDiscountOverridePercent=null;
    if(billingDiscountReasonPromptContext){
        billingDiscountReasonPromptContext=null;
        document.getElementById("billingDiscountReasonPrompt")?.style.setProperty("display","none");
    }
    const discount=document.getElementById("billingDiscountSelect");
    const charge=document.getElementById("billingChargeSelect");
    const discountReason=document.getElementById("billingDiscountReason");
    if(discount)discount.value="";
    if(charge)charge.value="";
    if(discountReason)discountReason.value="";
    const discountOverride=document.getElementById("billingDiscountOverride");
    const chargeOverride=document.getElementById("billingChargeOverride");
    if(discountOverride)discountOverride.value="";
    if(chargeOverride)chargeOverride.value="";
    cart.forEach(item=>{item.itemDiscountRuleId=null;});
    updateCart();
    updateBillingAdjustmentSummary();
    commitBillingDiscountSelectionSnapshot();
}

function updateBillingAdjustmentSummary(){
    const discountSelect=document.getElementById("billingDiscountSelect");
    const discountId=discountSelect?.value||"";
    const selectedDeal=discountId.startsWith("marketing:")
        ? marketingDeals.find(deal=>String(deal.id)===discountId.slice("marketing:".length))
        : null;
    const unavailableReason=selectedDeal?marketingDealUnavailableReason(selectedDeal):"";
    const eligibility=selectedDeal?marketingDealCartEligibility(selectedDeal):null;
    const discount=getSelectedBillingAdjustment(discountId);
    const charge=getSelectedBillingAdjustment(document.getElementById("billingChargeSelect")?.value||"");
    const discountOverride=billingOverrideInputValue("discount");
    const chargeOverride=billingOverrideInputValue("charge");
    const dealSummary=discountOverride!==""
        ? `Manual discount: ${money(Number(discountOverride)||0)}`
        : selectedDeal
        ? (unavailableReason?`Unavailable: ${selectedDeal.name}`:eligibility?.eligible?`Discount: ${selectedDeal.name}`:`Deal criteria pending: ${selectedDeal.name}`)
        : discount?`Discount: ${discount.name}`:"";
    const itemDiscountCount=cart.filter(item=>getCartItemDiscountAmount(item)>0).length;
    const currentBreakdown=getBillingBreakdown();
    const reasonSummary=Number(currentBreakdown.discount||0)>0&&currentBreakdown.discountReason?`Reason: ${currentBreakdown.discountReason}`:"";
    const summary=[dealSummary,reasonSummary,itemDiscountCount?`Item discounts: ${itemDiscountCount}`:"",chargeOverride!==""?`Manual charge: ${money(Number(chargeOverride)||0)}`:charge?`Charge: ${charge.name}`:""].filter(Boolean).join(" · ")||"No adjustments selected";
    setText("billingAdjustmentsSummary",summary);
    const ruleText=rule=>rule?`${rule.name} · ${rule.calculation==="percent"||rule.valueType==="percentage"?`${Number(rule.value||0)}%`:money(rule.value)}`:"";
    const help=document.getElementById("billingDiscountRuleHelp");
    let helpText=discountOverride!==""?`Manual discount · ${money(Number(discountOverride)||0)} (fixed amount)`:discount?ruleText(discount):"No discount selected.";
    let helpState="";
    if(selectedDeal&&discountOverride===""){
        if(unavailableReason){helpText=`Cannot apply this deal: ${unavailableReason}.`;helpState="is-warning";}
        else if(eligibility?.eligible){helpText="Eligible — all required items are in this order.";helpState="is-success";}
        else{helpText=`Not eligible yet. ${(eligibility?.messages||[]).join(" ")}`;helpState="is-warning";}
    }
    if(help){help.textContent=helpText;help.classList.toggle("is-warning",helpState==="is-warning");help.classList.toggle("is-success",helpState==="is-success");}
    setText("billingChargeRuleHelp",chargeOverride!==""?`Manual charge · ${money(Number(chargeOverride)||0)} (fixed amount)`:charge?ruleText(charge):"No charge selected.");
    const applyButton=document.getElementById("billingAdjustmentApplyButton");
    if(applyButton){
        const blocked=Boolean(selectedDeal&&(unavailableReason||!eligibility?.eligible));
        applyButton.disabled=blocked;
        applyButton.title=blocked?helpText:"";
        const tableDiscount=tableViewItemEditorState?.mode==="discount";
        applyButton.textContent=blocked?"Add required items first":tableDiscount?"Save changes":"Save to Cart";
        const checkout=document.getElementById("billingDiscountCheckoutButton");if(checkout)checkout.disabled=blocked||(tableDiscount&&!canCheckoutTableViewDiscountOrder());
    }
    setText("billingAdjustmentDialogTotal",`Order total: ${money(currentBreakdown.total)}`);
    if(document.getElementById("billingAdjustmentsDialog")?.style.display==="flex")renderBillingDiscountPicker();
}


async function editOpenOrder(orderId, options = {}) {
    try {
        const data = await api(`/orders/${orderId}`);
        const status=String(data.order?.status||"").toLowerCase();
        const isClosed=status==='completed';
        const canEditClosed=isClosed&&(data.order?.bill_printed_at?hasPermission('orders','edit_after_print'):hasPermission('orders','edit_closed'));
        const canEditActive=!isClosed&&status!=='cancelled'&&(hasPermission('orders','edit_open')||hasPermission('orders','edit'));
        if(status==='cancelled'||(isClosed&&!canEditClosed)||(!isClosed&&!canEditActive)){ alert(isClosed?'You do not have permission to edit this closed bill.':'You do not have permission to edit this open order.'); return false; }
        currentOpenOrderId = orderId;
        currentOpenOrderData = data;
        cartItemCancellationReasons = [];
        cart = (data.items || []).map(item => ({
            id: item.menu_id || ("order-item-" + item.id),
            variantId: item.variant_id || null,
            cartKey: `${item.variant_id ? `${item.menu_id}:${item.variant_id}` : String(item.menu_id || item.id)}:${(item.options || []).flatMap(set => set.options || []).map(option => String(option.id)).sort().join(",")}`,
            name: item.item_name,
            price: Number(item.price),
            basePrice: Number(item.price)-((item.options||[]).flatMap(set=>set.options||[]).reduce((sum,option)=>sum+Number(option.price||0),0)),
            options: item.options || [],
            quantity: Number(item.quantity),
            orderItemId: Number(item.id),
            savedQuantity: Number(item.quantity),
            unit: item.unit || "ea",
            taxRate: Number(item.tax_rate ?? 5),
            taxMode: item.tax_mode === "inclusive" ? "inclusive" : "exclusive",
            itemDiscountRuleId: Number(item.item_discount_rule_id)||null
        }));
        orderType = data.order.order_type || "Dine-in";
        currentBillingPOSModuleKey = data.order.table_number ? "tableView" : "newOrder";
        selectedPOSChannelKey = getStoredOrderSaleChannelKey(data.order);
        setOrderType(orderType, true, false);
        if (selectedPOSChannelKey) await loadMenu();
        const table = document.getElementById("tableNumber");
        if (table) table.value = data.order.table_number || "";
        setBillingPaxForTable(data.order.table_number, data.order.pax || 1);
        const ds=document.getElementById("billingDiscountSelect");
        const cs=document.getElementById("billingChargeSelect");
        if(ds) ds.value=data.order.marketing_deal_id ? `marketing:${data.order.marketing_deal_id}` : data.order.discount_adjustment_id ? String(data.order.discount_adjustment_id) : "";
        if(cs) cs.value=data.order.charge_adjustment_id ? String(data.order.charge_adjustment_id) : "";
        renderBillingDiscountReasonOptions(data.order.discount_adjustment_name || "");
        setBillingOverrideFieldsFromOrder(data.order);
        const n=document.getElementById("billingCustomerNameQuick"); if(n)n.value=data.order.customer_name||"";
        const p=document.getElementById("billingCustomerPhoneQuick"); if(p)p.value=data.order.customer_phone||"";
        const e=document.getElementById("billingCustomerEmailQuick"); if(e)e.value=data.order.customer_email||"";
        fillBillingCustomerFields(data.order);
        const note=document.getElementById("billingOrderNotes"); if(note)note.value=data.order.notes||"";
        updateCart();
        const saveButton=document.getElementById('saveOrderBtn');if(saveButton)saveButton.textContent=status==='completed'?'💾 Save Bill Changes':'💾 Save Order';
        const orderBadge=document.getElementById('billingOrderState');if(orderBadge)orderBadge.textContent=status==='completed'?(data.order.bill_printed_at?'Editing printed bill':'Editing closed bill'):'Editing open order';
        if (!options.stayOnTableView) showPage("new-order");
        return true;
    } catch(e) {
        alert("Unable to edit open order: "+e.message);
        return false;
    }
}

function openBillingAdjustmentModal(id=null) {
    const item=id?billingAdjustments.find(x=>Number(x.id)===Number(id)):null;
    document.getElementById("billingAdjustmentEditingId").value=item?.id||"";
    document.getElementById("billingAdjustmentName").value=item?.name||"";
    document.getElementById("billingAdjustmentKind").value=item?.kind||"discount";
    document.getElementById("billingAdjustmentLevel").value=item?.application_level||"order";
    document.getElementById("billingAdjustmentCalculation").value=item?.calculation||"percent";
    document.getElementById("billingAdjustmentValue").value=item?.value??"";
    document.getElementById("billingAdjustmentReasonRequired").checked=item?.reason_required!==false;
    document.getElementById("billingAdjustmentModalTitle").textContent = item ? "Edit Discount / Charge" : "Create Discount / Charge";
    renderBillingAdjustmentAppliesOptions(item?.applies_to||"all");
    document.getElementById("billingAdjustmentDescription").value=item?.description||"";
    syncBillingAdjustmentLevelControl();
    document.getElementById("billingAdjustmentModal").style.display="flex";
}

function syncBillingAdjustmentLevelControl(){
    const kind=document.getElementById("billingAdjustmentKind")?.value||"discount";
    const field=document.getElementById("billingAdjustmentLevelField");
    const level=document.getElementById("billingAdjustmentLevel");
    const reasonField=document.getElementById("billingAdjustmentReasonRequiredField");
    if(field)field.hidden=kind!=="discount";
    if(level)level.disabled=kind!=="discount";
    if(reasonField)reasonField.hidden=kind!=="discount";
}

function closeBillingAdjustmentModal(){document.getElementById("billingAdjustmentModal")?.style.setProperty("display","none");}

function renderBillingAdjustmentAppliesOptions(selected="all"){
    const select=document.getElementById("billingAdjustmentApplies");
    if(!select)return;
    const key=String(selected||"all").toLowerCase().replace(/[\s-]+/g,"_");
    select.innerHTML='<option value="all">All Channels</option>'+POS_CHANNELS.map(channel=>`<option value="${esc(channel.key)}">${esc(channel.label)}</option>`).join("");
    select.value=[...select.options].some(option=>option.value===key)?key:"all";
}

async function saveBillingAdjustment(){
    const id=document.getElementById("billingAdjustmentEditingId")?.value;
    const payload={
        name:document.getElementById("billingAdjustmentName")?.value.trim(),
        type:document.getElementById("billingAdjustmentKind")?.value,
        applicationLevel:document.getElementById("billingAdjustmentLevel")?.value||"order",
        valueType:document.getElementById("billingAdjustmentCalculation")?.value==="percent"?"percent":"amount",
        value:Number(document.getElementById("billingAdjustmentValue")?.value||0),
        appliesTo:document.getElementById("billingAdjustmentApplies")?.value||"all",
        reasonRequired:document.getElementById("billingAdjustmentKind")?.value==="discount"&&document.getElementById("billingAdjustmentReasonRequired")?.checked===true,
        description:document.getElementById("billingAdjustmentDescription")?.value.trim()||""
    };
    if(!payload.name||!Number.isFinite(payload.value)||payload.value<0)return alert("Enter a valid name and amount.");
    try{
        await api(id?`/billing-adjustments/${id}`:"/billing-adjustments",{method:id?"PUT":"POST",body:JSON.stringify(payload)});
        closeBillingAdjustmentModal();await loadBillingAdjustmentMaster();alert(id?"Adjustment updated successfully.":"Adjustment created successfully.");
    }catch(e){alert(e.message);}
}

async function loadBillingAdjustmentMaster() {
    try { billingAdjustments = normalizeBillingAdjustments(await api("/billing-adjustments")); renderBillingAdjustmentMaster(); renderBillingAdjustmentSelectors(); }
    catch (e) { console.error("Adjustment master load failed:", e); }
}

function renderBillingAdjustmentMaster() {
    const body=document.getElementById("billingAdjustmentsBody");
    if(!body)return;
    body.innerHTML=billingAdjustments.length ? billingAdjustments.map(x=>`
        <tr>
            <td><strong>${esc(x.name)}</strong><br><small>${esc(x.description||"")}</small></td>
            <td>${x.kind==="discount"?"Discount":"Charge"}</td>
            <td>${x.kind==="discount"?(x.application_level==="item"?"Item":"Order"):"Order"}</td>
            <td>${x.calculation==="percent"?esc(x.value)+"%":money(x.value)}</td>
            <td>${esc(x.applies_to==="all"?"All Channels":getSaleChannel(x.applies_to)?.label||x.applies_to)}</td>
            <td><span class="adjustment-status ${x.active?"active":"inactive"}">${x.active?"Active":"Inactive"}</span></td>
            <td class="table-actions">
                <button onclick="openBillingAdjustmentModal(${x.id})">✏️ Edit</button>
                <button onclick="toggleBillingAdjustment(${x.id})">${x.active?"Disable":"Enable"}</button>
                <button onclick="deleteBillingAdjustment(${x.id})">🗑️ Delete</button>
            </td>
        </tr>`).join("") : `<tr><td colspan="7" class="empty">No discounts or charges created yet.</td></tr>`;
}

async function toggleBillingAdjustment(id){try{await api(`/billing-adjustments/${id}/toggle`,{method:"PUT"});await loadBillingAdjustmentMaster();}catch(e){alert(e.message);}}

async function deleteBillingAdjustment(id){if(!confirm("Delete this discount/charge?"))return;try{await api(`/billing-adjustments/${id}`,{method:"DELETE"});await loadBillingAdjustmentMaster();}catch(e){alert(e.message);}}


function showMarketingSection(section) {
    const promotions = document.getElementById("marketingPromotionsPanel");
    const loyalty = document.getElementById("loyalty");
    const prompt = document.getElementById("marketingSectionPrompt");
    const promotionsCard = document.getElementById("marketingPromotionsFeatureCard");
    const loyaltyCard = document.getElementById("marketingLoyaltyFeatureCard");
    if (section === "loyalty" && (!hasPermission("loyalty", "view") || !loyalty || !loyaltyCard || loyaltyCard.hidden)) return;
    const showPromotions = section === "promotions";
    if (!showPromotions && section !== "loyalty") return;
    if (promotions) promotions.hidden = !showPromotions;
    if (loyalty) loyalty.hidden = showPromotions;
    if (prompt) prompt.hidden = true;
    if (promotionsCard) {
        promotionsCard.classList.toggle("is-active", showPromotions);
        promotionsCard.setAttribute("aria-expanded", String(showPromotions));
    }
    if (loyaltyCard) {
        loyaltyCard.classList.toggle("is-active", !showPromotions);
        loyaltyCard.setAttribute("aria-expanded", String(!showPromotions));
    }
    const panel = showPromotions ? promotions : loyalty;
    panel?.scrollIntoView({ behavior: "smooth", block: "start" });
}
let marketingPushCampaigns = [];
let marketingPushConfig = null;
async function loadMarketingPushCampaigns() {
    const list=document.getElementById("marketingPushCampaigns"), status=document.getElementById("marketingPushStatus"), create=document.getElementById("marketingPushCreateButton");
    if(!list||!status)return;
    try {
        const [settings,history]=await Promise.all([api("/marketing/push-settings"),api("/marketing/push-campaigns")]);
        marketingPushConfig=settings||{};marketingPushCampaigns=Array.isArray(history.campaigns)?history.campaigns:[];
        const subscriberCount=Number(settings.subscriberCount||0);
        const ready=settings.configured&&settings.menuEnabled;
        status.textContent=!settings.configured?"Push sending is unavailable because web push delivery is not configured on this POS server.":!settings.menuEnabled?"Publish the Table QR menu before collecting subscribers or sending messages.":subscriberCount===0?"The QR menu is published, but no guests have subscribed yet. Invite guests to tap Get offers on the QR menu.":subscriberCount+" guest device(s) subscribed. You can create a message.";
        if(create){create.disabled=!ready||subscriberCount===0;create.title=!settings.configured?"Web push delivery is not configured on this POS server.":!settings.menuEnabled?"Publish the Table QR menu first.":subscriberCount===0?"Invite guests to subscribe from the QR menu first.":"";}
        renderMarketingPushCampaigns();
    } catch(error) { marketingPushCampaigns=[];status.textContent="Could not load notification setup: "+error.message;if(create)create.disabled=true;list.innerHTML='<div class="marketing-empty-state">Notification setup is unavailable.</div>'; }
}
function renderMarketingPushCampaigns(){const list=document.getElementById("marketingPushCampaigns");if(!list)return;if(!marketingPushCampaigns.length){list.innerHTML='<div class="marketing-empty-state">No customer messages have been sent yet.</div>';return;}list.innerHTML=marketingPushCampaigns.map(c=>{const date=c.sent_at||c.created_at;return `<article class="marketing-push-card"><div class="marketing-push-card-top"><span>${esc(String(c.status||"sent").toUpperCase())}</span><span>${date?esc(formatPOSDateTime(date)):""}</span></div><h4>${esc(c.title||"Promotion")}</h4><p>${esc(c.message||"")}</p><small>Sent ${Number(c.sent_count||0)} - Failed ${Number(c.failed_count||0)} - Audience ${Number(c.subscriber_count||0)}</small><button type="button" class="table-action-btn" onclick="deleteMarketingPushCampaign(${Number(c.id)})">Delete message</button></article>`;}).join("");}
async function deleteMarketingPushCampaign(id){if(!Number.isInteger(Number(id))||!confirm("Delete this notification message from your history?"))return;try{await api(`/marketing/push-campaigns/${Number(id)}`,{method:"DELETE"});marketingPushCampaigns=marketingPushCampaigns.filter(c=>Number(c.id)!==Number(id));renderMarketingPushCampaigns();showProfileToast("Notification message deleted.");}catch(error){alert(error.message||"Could not delete the notification message.");}}
function openMarketingPushForm(){if(!marketingPushConfig?.configured){alert("Web push delivery is not configured on this POS server. Ask your POS administrator to enable it.");return;}if(!marketingPushConfig?.menuEnabled){alert("Publish the Table QR menu before sending a message.");return;}if(!Number(marketingPushConfig?.subscriberCount||0)){alert("No guests have subscribed yet. Invite guests to tap Get offers on the QR menu.");return;}document.getElementById("marketingPushTitle").value="";document.getElementById("marketingPushMessage").value="";document.getElementById("marketingPushFormStatus").textContent="";const button=document.getElementById("marketingPushSendButton");button.disabled=false;button.textContent="Send to subscribers";document.getElementById("marketingPushModal").style.display="flex";}
function closeMarketingPushForm(){document.getElementById("marketingPushModal")?.style.setProperty("display","none");}
async function sendMarketingPushCampaign(){const title=document.getElementById("marketingPushTitle").value.trim(),message=document.getElementById("marketingPushMessage").value.trim(),button=document.getElementById("marketingPushSendButton"),status=document.getElementById("marketingPushFormStatus");if(!title||!message){status.textContent="Add a title and message first.";return;}button.disabled=true;button.textContent="Sending...";status.textContent="Sending to subscribed devices...";try{const result=await api("/marketing/push-campaigns",{method:"POST",body:JSON.stringify({title,message})});status.textContent=result.message||"Message sent.";await loadMarketingPushCampaigns();button.textContent="Sent";setTimeout(closeMarketingPushForm,900);}catch(error){status.textContent=error.message||"Could not send this message.";button.disabled=false;button.textContent="Try again";}}

let marketingDeals = [];
let editingMarketingDealId = null;
const MARKETING_DEAL_TYPES = ["Discount", "Buy X", "Buy X Get X", "Buy X Get Y", "Voucher", "Payment Deals", "Meal Deals", "Slab-Based Discount"];
const MARKETING_WEEKDAYS = [
    { key: "mon", label: "Mon" }, { key: "tue", label: "Tue" }, { key: "wed", label: "Wed" },
    { key: "thu", label: "Thu" }, { key: "fri", label: "Fri" }, { key: "sat", label: "Sat" }, { key: "sun", label: "Sun" }
];

async function loadMarketingDeals() {
    const grid = document.getElementById("marketingDealsGrid");
    if (grid) grid.innerHTML = '<div class="marketing-empty-state">Loading deals…</div>';
    try {
        const result = await api("/marketing/deals");
        marketingDeals = Array.isArray(result.deals) ? result.deals : [];
        renderMarketingDeals();
        renderBillingAdjustmentSelectors();
    } catch (error) {
        marketingDeals = [];
        renderBillingAdjustmentSelectors();
        if (grid) grid.innerHTML = `<div class="marketing-empty-state">Unable to load deals: ${esc(error.message)}</div>`;
    }
}
function renderMarketingDeals() {
    const grid = document.getElementById("marketingDealsGrid");
    if (!grid) return;
    const term = String(document.getElementById("marketingDealSearch")?.value || "").trim().toLowerCase();
    const type = document.getElementById("marketingDealTypeFilter")?.value || "";
    const shown = marketingDeals.filter(deal => {
        const categories = Array.isArray(deal.categories) && deal.categories.length ? deal.categories.join(" ") : deal.category || "";
        return (!term || `${deal.name || ""} ${deal.type || ""} ${categories}`.toLowerCase().includes(term)) && (!type || deal.type === type);
    });
    const activeCount = document.getElementById("marketingActiveCount");
    if (activeCount) activeCount.textContent = String(marketingDeals.filter(deal => deal.active !== false).length);
    const channelCount = document.getElementById("marketingChannelCount");
    if (channelCount) channelCount.textContent = String(new Set(marketingDeals.flatMap(deal => deal.channels || [])).size || POS_CHANNELS.length);
    if (!shown.length) {
        grid.innerHTML = `<div class="marketing-empty-state">${marketingDeals.length ? "No deals match those filters." : "No deals created yet. Create a deal to get started."}</div>`;
        return;
    }
    grid.innerHTML = shown.map(deal => {
        const schedule = [deal.startDate, deal.endDate].filter(Boolean).join(" – ") || "No date limit";
        const dealDays = Array.isArray(deal.days) && deal.days.length ? deal.days : MARKETING_WEEKDAYS.map(day => day.key);
        const daySummary = dealDays.length === 7 ? "Every day" : MARKETING_WEEKDAYS.filter(day => dealDays.includes(day.key)).map(day => day.label).join(", ");
        const hourSummary = deal.startTime && deal.endTime ? deal.startTime + "–" + deal.endTime : "All day";
        const offer = Number(deal.bundlePrice) > 0
            ? marketingDealOfferLabel(deal)
            : deal.type && deal.type.startsWith("Buy") ? `Buy ${Number(deal.buyQuantity || 1)} · Get ${Number(deal.getQuantity || 1)}` : deal.value ? `${deal.valueType === "percentage" ? `${deal.value}% off` : money(deal.value)}` : "Custom offer";
        const channels = (deal.channels || []).map(key => POS_CHANNELS.find(channel => channel.key === key)?.label).filter(Boolean).join(", ") || "All channels";
        const categorySummary = Array.isArray(deal.categories) && deal.categories.length ? deal.categories.join(", ") : deal.category || "All categories";
        const itemSummary=deal.itemName||(deal.itemNames||[]).join(", ");
        const safeDealId = esc(JSON.stringify(String(deal.id || "")));
        return `<article class="marketing-deal-card ${deal.active === false ? "inactive" : ""}"><div class="marketing-deal-card-top"><span class="marketing-deal-type">${esc(deal.type || "Deal")}</span><span class="marketing-deal-status">${deal.active === false ? "Inactive" : "Active"}</span></div><h3>${esc(deal.name || "Untitled deal")}</h3><p>${esc(categorySummary)}${itemSummary ? ` · ${esc(itemSummary)}` : ""}</p><div class="marketing-deal-offer">${esc(offer)}</div><div class="marketing-deal-meta"><span>📅 ${esc(schedule)}</span><span>🗓️ ${esc(daySummary)} · ${esc(hourSummary)}</span><span>🛒 ${esc(channels)}</span></div><div class="marketing-deal-actions"><button type="button" onclick="openMarketingDealForm(${safeDealId})">Edit</button><button type="button" onclick="toggleMarketingDeal(${safeDealId})">${deal.active === false ? "Enable" : "Disable"}</button><button type="button" onclick="deleteMarketingDeal(${safeDealId})">Delete</button></div></article>`;
    }).join("");
}
function populateMarketingDealOptions(selected = {}) {
    const categoryOptions = document.getElementById("marketingDealCategoryOptions");
    const itemOptions = document.getElementById("marketingDealItemOptions");
    const rewardOptions = document.getElementById("marketingRewardItemOptions");
    const existingCategories = [...(categoryOptions?.querySelectorAll('input:checked') || [])].map(input => input.value);
    const existingItems = [...(itemOptions?.querySelectorAll('input:checked') || [])].map(input => input.value);
    const existingRewards = [...(rewardOptions?.querySelectorAll('input:checked') || [])].map(input => input.value);
    const hasSelectedCategories = Object.prototype.hasOwnProperty.call(selected, "categories") || Object.prototype.hasOwnProperty.call(selected, "category");
    const selectedCategories = hasSelectedCategories
        ? (Array.isArray(selected.categories) ? selected.categories : (selected.category ? [selected.category] : [])).map(value => String(value || "").trim()).filter(Boolean)
        : existingCategories;
    const selectedIds = Array.isArray(selected.itemIds)
        ? selected.itemIds
        : selected.itemId ? [selected.itemId] : existingItems;
    const hasRewardSelection = Object.prototype.hasOwnProperty.call(selected, "rewardItemIds") || Object.prototype.hasOwnProperty.call(selected, "rewardItemId");
    const selectedRewardIds = hasRewardSelection
        ? (Array.isArray(selected.rewardItemIds) ? selected.rewardItemIds : selected.rewardItemId ? [selected.rewardItemId] : [])
        : existingRewards;
    const chosenCategories = new Set(selectedCategories.map(value => value.toLowerCase()));
    const chosenItems = new Set((Array.isArray(selectedIds) ? selectedIds : []).map(String));
    const chosenRewards = new Set((Array.isArray(selectedRewardIds) ? selectedRewardIds : []).map(String));
    const categories = [...new Set([
        ...(menuCategories || []).filter(category => category.active !== false).map(category => String(category.name || "").trim()),
        ...currentMenu.map(item => String(item.category || "").trim()),
        ...selectedCategories
    ].filter(Boolean))].sort((a, b) => a.localeCompare(b));
    if (categoryOptions) {
        categoryOptions.innerHTML = categories.length ? categories.map(category => {
            const value = esc(category);
            const count = currentMenu.filter(item => String(item.category || "").trim().toLowerCase() === category.toLowerCase()).length;
            return `<label class="marketing-picker-option"><input type="checkbox" value="${value}" ${chosenCategories.has(category.toLowerCase()) ? "checked" : ""} onchange="handleMarketingDealCategoriesChange()"><span><strong>${value}</strong><small>${count} ${count === 1 ? "item" : "items"}</small></span></label>`;
        }).join("") : '<div class="marketing-picker-empty">No categories available.</div>';
    }
    const eligibleItems = selectedCategories.length
        ? currentMenu.filter(item => chosenCategories.has(String(item.category || "").trim().toLowerCase()))
        : currentMenu;
    if (itemOptions) {
        itemOptions.innerHTML = eligibleItems.length ? eligibleItems.map(item => {
            const value = esc(item.id);
            const name = esc(item.name);
            const category = esc(item.category || "Uncategorized");
            return `<label class="marketing-picker-option"><input type="checkbox" value="${value}" ${chosenItems.has(String(item.id)) ? "checked" : ""} onchange="updateMarketingDealPickerSummary()"><span><strong>${name}</strong><small>${category}</small></span></label>`;
        }).join("") : '<div class="marketing-picker-empty">No menu items in these categories.</div>';
    }
    if (rewardOptions) {
        rewardOptions.innerHTML = currentMenu.length ? currentMenu.map(item => {
            const value = esc(item.id);
            const name = esc(item.name);
            const category = esc(item.category || "Uncategorized");
            return `<label class="marketing-picker-option"><input type="checkbox" value="${value}" ${chosenRewards.has(String(item.id)) ? "checked" : ""} onchange="updateMarketingRewardPickerSummary()"><span><strong>${name}</strong><small>${category}</small></span></label>`;
        }).join("") : '<div class="marketing-picker-empty">No menu items available.</div>';
    }
    filterMarketingDealCategories(document.getElementById("marketingDealCategorySearch")?.value || "");
    filterMarketingDealItems(document.getElementById("marketingDealItemSearch")?.value || "");
    filterMarketingRewardItems(document.getElementById("marketingRewardItemSearch")?.value || "");
}
function handleMarketingDealCategoriesChange() {
    const categories = [...(document.querySelectorAll("#marketingDealCategoryOptions input:checked"))].map(input => input.value);
    const itemIds = [...(document.querySelectorAll("#marketingDealItemOptions input:checked"))].map(input => input.value);
    populateMarketingDealOptions({ categories, itemIds });
}
function updateMarketingDealPickerSummary() {
    const categories = [...document.querySelectorAll("#marketingDealCategoryOptions input:checked")];
    const items = [...document.querySelectorAll("#marketingDealItemOptions input:checked")];
    const categorySummary = document.getElementById("marketingDealCategorySummary");
    const itemSummary = document.getElementById("marketingDealItemSummary");
    if (categorySummary) categorySummary.textContent = categories.length ? `${categories.length} ${categories.length === 1 ? "category" : "categories"} selected` : "Leave blank to include every category.";
    if (itemSummary) itemSummary.textContent = items.length ? `${items.length} ${items.length === 1 ? "item" : "items"} selected` : "Leave blank to include all items in the selected categories.";
}
function filterMarketingDealCategories(value = "") {
    const term = String(value || "").trim().toLowerCase();
    const labels = [...document.querySelectorAll("#marketingDealCategoryOptions .marketing-picker-option")];
    let visible = 0;
    labels.forEach(label => { const matches = !term || label.textContent.toLowerCase().includes(term); label.hidden = !matches; if (matches) visible++; });
    const summary = document.getElementById("marketingDealCategorySummary");
    if (summary) summary.textContent = labels.length && !visible ? "No categories match your search." : [...document.querySelectorAll("#marketingDealCategoryOptions input:checked")].length ? `${document.querySelectorAll("#marketingDealCategoryOptions input:checked").length} selected` : "Leave blank to include every category.";
}
function filterMarketingDealItems(value = "") {
    const term = String(value || "").trim().toLowerCase();
    const labels = [...document.querySelectorAll("#marketingDealItemOptions .marketing-picker-option")];
    let visible = 0;
    labels.forEach(label => { const matches = !term || label.textContent.toLowerCase().includes(term); label.hidden = !matches; if (matches) visible++; });
    const summary = document.getElementById("marketingDealItemSummary");
    if (summary) {
        const selected = document.querySelectorAll("#marketingDealItemOptions input:checked").length;
        summary.textContent = labels.length && !visible ? "No menu items match your search." : selected ? `${selected} selected` : "Leave blank to include all items in the selected categories.";
    }
}
function updateMarketingRewardPickerSummary() {
    const selected = document.querySelectorAll("#marketingRewardItemOptions input:checked").length;
    const summary = document.getElementById("marketingRewardItemSummary");
    if (summary) summary.textContent = selected ? `${selected} reward ${selected === 1 ? "item" : "items"} selected` : "Leave blank to use eligible items as rewards.";
}
function filterMarketingRewardItems(value = "") {
    const term = String(value || "").trim().toLowerCase();
    const labels = [...document.querySelectorAll("#marketingRewardItemOptions .marketing-picker-option")];
    let visible = 0;
    labels.forEach(label => { const matches = !term || label.textContent.toLowerCase().includes(term); label.hidden = !matches; if (matches) visible++; });
    const summary = document.getElementById("marketingRewardItemSummary");
    if (summary) {
        const selected = document.querySelectorAll("#marketingRewardItemOptions input:checked").length;
        summary.textContent = labels.length && !visible ? "No reward items match your search." : selected ? `${selected} reward ${selected === 1 ? "item" : "items"} selected` : "Leave blank to use eligible items as rewards.";
    }
}
function marketingDealOfferLabel(deal) {
    const type = String(deal?.type || "").trim().toLowerCase();
    const buy = Math.max(1, Math.floor(Number(deal?.buyQuantity || 1)));
    const get = Math.max(1, Math.floor(Number(deal?.getQuantity || 1)));
    const bundlePrice = Number(deal?.bundlePrice || 0);
    if (bundlePrice > 0) {
        const priceLabel = money(bundlePrice);
        const rewardNames = Array.isArray(deal?.rewardItemNames) && deal.rewardItemNames.length
            ? deal.rewardItemNames
            : marketingDealRewardIds(deal).map(id => currentMenu.find(item => String(item.id) === id)?.name).filter(Boolean);
        const rewardName = rewardNames.length > 1 ? `one of ${rewardNames.slice(0, 2).join(" or ")}${rewardNames.length > 2 ? "…" : ""}` : String(deal?.rewardItemName || rewardNames[0] || "").trim();
        const rewardLabel = rewardName ? (get === 1 ? `Get ${rewardName} free` : `Get ${get} × ${rewardName} free`) : `Get ${get} free`;
        return ["buy x get x", "buy x get y", "meal deals"].includes(type)
            ? `Buy ${buy} for ${priceLabel} · ${rewardLabel}`
            : `Buy ${buy} for ${priceLabel}`;
    }
    return deal?.type || "Marketing deal";
}
async function openMarketingDealForm(id = null) {
    if (!currentMenu.length) {
        try { currentMenu = await loadMenuItems(); }
        catch (error) { alert("Could not load menu items for this deal: " + error.message); return; }
    }
    editingMarketingDealId = id;
    const deal = id === null ? null : marketingDeals.find(item => String(item.id) === String(id));
    document.getElementById("marketingDealModalTitle").textContent = deal ? "Edit Deal" : "Create Deal";
    document.getElementById("marketingDealName").value = deal?.name || "";
    document.getElementById("marketingDealDescription").value = deal?.description || "";
    document.getElementById("marketingDealType").value = deal?.type || "Discount";
    populateMarketingDealOptions(deal ? { ...deal, categories: Array.isArray(deal.categories) && deal.categories.length ? deal.categories : (deal.category ? [deal.category] : []) } : {categories:[],itemIds:[]});
    document.getElementById("marketingBuyQuantity").value = deal?.buyQuantity || 1;
    document.getElementById("marketingGetQuantity").value = deal?.getQuantity || 1;
    document.getElementById("marketingBundlePrice").value = deal?.bundlePrice ?? "";
    document.getElementById("marketingValueType").value = deal?.valueType || "amount";
    document.getElementById("marketingDealValue").value = deal?.value ?? "";
    document.getElementById("marketingDealStart").value = deal?.startDate || "";
    document.getElementById("marketingDealEnd").value = deal?.endDate || "";
    document.getElementById("marketingDealStartTime").value = deal?.startTime || "";
    document.getElementById("marketingDealEndTime").value = deal?.endTime || "";
    const selectedDays = new Set(Array.isArray(deal?.days) && deal.days.length ? deal.days : MARKETING_WEEKDAYS.map(day => day.key));
    const daysBox = document.getElementById("marketingDealDays");
    if (daysBox) daysBox.innerHTML = MARKETING_WEEKDAYS.map(day => `<label><input type="checkbox" value="${day.key}" ${selectedDays.has(day.key) ? "checked" : ""}>${day.label}</label>`).join("");
    document.getElementById("marketingMaxOccurrences").value = deal?.maxOccurrences ?? "";
    document.getElementById("marketingMinGroupSize").value = deal?.minGroupSize ?? "";
    document.getElementById("marketingRecurringPeriod").value = deal?.recurringPeriod || "None";
    const selectedChannels = new Set(deal?.channels || POS_CHANNELS.map(channel => channel.key));
    const channelBox = document.getElementById("marketingDealChannels");
    if (channelBox) channelBox.innerHTML = POS_CHANNELS.map(channel => `<label><input type="checkbox" value="${channel.key}" ${selectedChannels.has(channel.key) ? "checked" : ""}>${esc(channel.label)}</label>`).join("");
    document.getElementById("marketingForNewCustomers").checked = Boolean(deal?.forNewCustomers);
    document.getElementById("marketingUseMembership").checked = Boolean(deal?.useMembership);
    document.getElementById("marketingRequireAuthentication").checked = Boolean(deal?.requireAuthentication);
    document.getElementById("marketingEnforceAtCheckout").checked = Boolean(deal?.enforceAtCheckout);
    updateMarketingDealFields();
    document.getElementById("marketingDealModal").style.display = "flex";
}
function closeMarketingDealForm() { document.getElementById("marketingDealModal")?.style.setProperty("display", "none"); }
function updateMarketingDealFields() {
    const type = document.getElementById("marketingDealType")?.value || "Discount";
    const normalizedType = type.trim().toLowerCase();
    const buy = type.startsWith("Buy") || type === "Meal Deals";
    const get = type.includes("Get") || type === "Meal Deals";
    const supportsBundlePrice = ["buy x", "buy x get x", "buy x get y", "meal deals"].includes(normalizedType);
    const bundlePrice = Number(document.getElementById("marketingBundlePrice")?.value || 0);
    document.getElementById("marketingBuyQuantityField").style.display = buy ? "" : "none";
    document.getElementById("marketingGetQuantityField").style.display = get ? "" : "none";
    document.getElementById("marketingRewardItemField").style.display = (type === "Buy X Get Y" || type === "Meal Deals") ? "" : "none";
    document.getElementById("marketingBundlePriceField").style.display = supportsBundlePrice ? "" : "none";
    document.getElementById("marketingValueTypeField").style.display = supportsBundlePrice && bundlePrice > 0 ? "none" : "";
    document.getElementById("marketingDealValueField").style.display = supportsBundlePrice && bundlePrice > 0 ? "none" : "";
}
async function saveMarketingDeal() {
    const name = document.getElementById("marketingDealName").value.trim();
    if (!name) return alert("Enter a name for this deal.");
    const type = document.getElementById("marketingDealType").value;
    if (!MARKETING_DEAL_TYPES.includes(type)) return alert("Choose a valid deal type.");
    const normalizedType = type.trim().toLowerCase();
    const bundlePriceRaw = String(document.getElementById("marketingBundlePrice").value || "").trim();
    const supportsBundlePrice = ["buy x", "buy x get x", "buy x get y", "meal deals"].includes(normalizedType);
    const bundlePrice = bundlePriceRaw ? Number(bundlePriceRaw) : null;
    if (supportsBundlePrice && bundlePriceRaw && (!Number.isFinite(bundlePrice) || bundlePrice <= 0)) return alert("Enter a bundle price greater than zero.");
    const selectedDays = [...document.querySelectorAll("#marketingDealDays input:checked")].map(input => input.value);
    if (!selectedDays.length) return alert("Choose at least one deal day.");
    const startTime = document.getElementById("marketingDealStartTime").value || null;
    const endTime = document.getElementById("marketingDealEndTime").value || null;
    if (Boolean(startTime) !== Boolean(endTime)) return alert("Set both the start and end time, or leave both empty for all-day deals.");
    if (startTime && startTime === endTime) return alert("Deal start and end times must be different.");
    const prior = editingMarketingDealId === null ? null : marketingDeals.find(item => String(item.id) === String(editingMarketingDealId));
    const selectedCategories=[...document.querySelectorAll("#marketingDealCategoryOptions input:checked")].map(input=>input.value).filter(Boolean);
    const selectedItemIds=[...document.querySelectorAll("#marketingDealItemOptions input:checked")].map(input=>input.value).filter(Boolean);
    const selectedItems=currentMenu.filter(item=>selectedItemIds.includes(String(item.id)));
    const rewardItemIds = [...document.querySelectorAll("#marketingRewardItemOptions input:checked")].map(input => input.value).filter(Boolean);
    const rewardItems = currentMenu.filter(item => rewardItemIds.includes(String(item.id)));
    const rewardItemId = rewardItemIds[0] || null;
    const rewardItemNames = rewardItems.map(item => item.name);
    const rewardItemName = rewardItemNames[0] || null;
    const deal = {
        id: prior?.id || String(Date.now()), name, description: document.getElementById("marketingDealDescription").value.trim().slice(0, 240), type,
        category: selectedCategories[0] || "",
        categories: selectedCategories,
        itemIds: selectedItemIds,
        itemNames: selectedItems.map(item=>item.name),
        itemId: selectedItemIds[0] || null,
        itemName: selectedItems.map(item=>item.name).join(", "),
        buyQuantity: Math.max(1, Math.floor(Number(document.getElementById("marketingBuyQuantity").value || 1))),
        getQuantity: Math.max(1, Math.floor(Number(document.getElementById("marketingGetQuantity").value || 1))),
        rewardItemId,
        rewardItemName,
        rewardItemIds,
        rewardItemNames,
        bundlePrice: supportsBundlePrice ? bundlePrice : null,
        valueType: document.getElementById("marketingValueType").value,
        value: Math.max(0, Number(document.getElementById("marketingDealValue").value || 0)),
        startDate: document.getElementById("marketingDealStart").value || null,
        endDate: document.getElementById("marketingDealEnd").value || null,
        days: selectedDays,
        startTime,
        endTime,
        maxOccurrences: Number(document.getElementById("marketingMaxOccurrences").value || 0) || null,
        minGroupSize: Number(document.getElementById("marketingMinGroupSize").value || 0) || null,
        recurringPeriod: document.getElementById("marketingRecurringPeriod").value,
        channels: [...document.querySelectorAll("#marketingDealChannels input:checked")].map(input => input.value),
        forNewCustomers: document.getElementById("marketingForNewCustomers").checked,
        useMembership: document.getElementById("marketingUseMembership").checked,
        requireAuthentication: document.getElementById("marketingRequireAuthentication").checked,
        enforceAtCheckout: document.getElementById("marketingEnforceAtCheckout").checked,
        active: prior?.active !== false
    };
    const next = marketingDeals.filter(item => String(item.id) !== String(deal.id)).concat(deal);
    try {
        await api("/marketing/deals", { method: "PUT", body: JSON.stringify({ deals: next }) });
        marketingDeals = next;
        closeMarketingDealForm();
        renderMarketingDeals();
        renderBillingAdjustmentSelectors();
        showProfileToast("Deal saved.");
    } catch (error) { alert("Could not save deal: " + error.message); }
}
async function toggleMarketingDeal(id) {
    const next = marketingDeals.map(deal => String(deal.id) === String(id) ? { ...deal, active: deal.active === false } : deal);
    try { await api("/marketing/deals", { method: "PUT", body: JSON.stringify({ deals: next }) }); marketingDeals = next; renderMarketingDeals(); renderBillingAdjustmentSelectors(); }
    catch (error) { alert(error.message); }
}
async function deleteMarketingDeal(id) {
    if (!confirm("Delete this deal?")) return;
    const next = marketingDeals.filter(deal => String(deal.id) !== String(id));
    try { await api("/marketing/deals", { method: "PUT", body: JSON.stringify({ deals: next }) }); marketingDeals = next; renderMarketingDeals(); renderBillingAdjustmentSelectors(); }
    catch (error) { alert(error.message); }
}
async function selectBillingTable(tableNumber, status, pax = null) {
    const normalized = String(status || "").toLowerCase();
    if (normalized !== "available" && normalized !== "occupied") return;
    const input = document.getElementById("tableNumber");
    if (input) input.value = tableNumber;

    if (normalized === "occupied") {
        try {
            const orders = await api("/orders?scope=table");
            const active = orders
                .filter(order => String(order.table_number) === String(tableNumber))
                .filter(order => !["completed", "cancelled"].includes(String(order.status || "").toLowerCase()))
                .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
            if (!active) return alert("Table " + tableNumber + " is occupied, but no active order was found.");
            if (hasPermission("orders", "edit_open") || hasPermission("orders", "edit")) {
                await editOpenOrder(active.id);
                return;
            }
            if (!hasPermission("orders", "view")) return alert("You do not have permission to open this table order.");
            showPage("orders");
            window.currentOrdersTab = "open";
            const statusFilter = document.getElementById("ordersStatusFilter");
            if (statusFilter) statusFilter.value = "";
            await updateOrdersTable(true, false);
            await viewOrder(active.id);
            return;
        } catch (error) {
            return alert("Unable to open the table order: " + error.message);
        }
    }

    currentBillingPOSModuleKey = "tableView";
    selectedPOSChannelKey = getPOSChannelPreferences().tableView.defaultChannel;
    setOrderType("Dine-in", true);
    const selectedTable = (restaurantTables || []).find(table => String(table.table_number) === String(tableNumber));
    const initialPax = pax ?? (selectedTable?.is_temporary ? selectedTable.capacity : 1);
    setBillingPaxForTable(tableNumber, initialPax);
    updateBillingTableSelection();
    showPage("new-order");
    await loadMenu();
}
function updateBillingTableSelection() {
    const selected = document.getElementById("tableNumber")?.value || "";
    document.querySelectorAll(".billing-table-card").forEach(btn => {
        btn.classList.toggle("selected", btn.querySelector(".billing-table-number")?.textContent === selected);
    });
}

function renderPOSPreferences() {
    const container = document.getElementById("posPreferencesRows");
    if (!container) return;
    const preferences = getPOSChannelPreferences();
    const modules = [{ key: "newOrder", label: "Take New Order" }, { key: "tableView", label: "Table View" }];
    container.innerHTML = modules.map(module => {
        const settings = preferences[module.key];
        const checks = POS_CHANNELS.map(channel => {
            const id = "posChannel_" + module.key + "_" + channel.key;
            return "<label class=\"pos-channel-check\" for=\"" + id + "\"><input id=\"" + id + "\" data-pos-module=\"" + module.key + "\" data-pos-channel=\"" + channel.key + "\" type=\"checkbox\" " + (settings.channels.includes(channel.key) ? "checked" : "") + " onchange=\"updatePOSDefaultOptions('" + module.key + "')\"><span>" + esc(channel.label) + "</span></label>";
        }).join("");
        const options = settings.channels.map(key => {
            const channel = POS_CHANNELS.find(entry => entry.key === key);
            return channel ? "<option value=\"" + esc(key) + "\">" + esc(channel.label) + "</option>" : "";
        }).join("");
        return "<div class=\"pos-preferences-row\"><strong>" + esc(module.label) + "</strong><div class=\"pos-channel-checks\">" + checks + "</div><select id=\"posDefault_" + module.key + "\" aria-label=\"" + esc(module.label) + " default channel\">" + options + "</select></div>";
    }).join("");
}
function renderCustomerInfoRequirements() {
    const container = document.getElementById("customerInfoRequirementsRows");
    if (!container) return;
    const requirements = normalizeCustomerInfoRequirements();
    container.innerHTML = POS_CHANNELS.map(channel => `
        <div class="customer-info-requirement-row">
            <div class="customer-info-requirement-channel"><span class="customer-info-channel-icon" aria-hidden="true">${channel.qrMenu ? "⌁" : channel.orderType === "Dine-in" ? "⌂" : "↗"}</span><div><strong>${esc(channel.label)}</strong><small>${channel.qrMenu ? "Guest QR orders" : channel.orderType === "Dine-in" ? "Dine-in billing" : "Takeaway / delivery billing"}</small></div></div>
            <label class="customer-info-requirement-control" for="customerInfoRequirement_${esc(channel.key)}"><span>Customer details</span><select id="customerInfoRequirement_${esc(channel.key)}" aria-label="Customer information requirement for ${esc(channel.label)}"><option value="optional" ${requirements[channel.key] === "optional" ? "selected" : ""}>Optional</option><option value="required" ${requirements[channel.key] === "required" ? "selected" : ""}>Required</option></select></label>
        </div>`).join("") || '<p class="access-muted">Add a sale channel to configure its customer information requirement.</p>';
}
function readCustomerInfoRequirementsFromForm() {
    return Object.fromEntries(POS_CHANNELS.map(channel => [
        channel.key,
        document.getElementById("customerInfoRequirement_" + channel.key)?.value === "required" ? "required" : "optional"
    ]));
}
function renderSalesChannels() {
    const list = document.getElementById("salesChannelsList");
    if (!list) return;
    list.innerHTML = POS_CHANNELS.map(channel => {const isBuiltIn=BUILT_IN_POS_CHANNEL_KEYS.has(channel.key);const kotMode=getKOTPrintModeForChannel(channel.key);const kotOptions=channel.qrMenu?`<option value="never" ${kotMode==="never"?'selected':''}>Do not auto-print</option><option value="accepted" ${kotMode==="accepted"?'selected':''}>Auto print when order is accepted</option>`:`<option value="never" ${kotMode==="never"?'selected':''}>Do not auto-print</option><option value="save" ${kotMode==="save"?'selected':''}>Print when order is saved</option><option value="checkout" ${kotMode==="checkout"?'selected':''}>Print on checkout</option>`;const kotHint=channel.qrMenu?"Controls automatic KOT printing after the guest order is accepted.":"Controls automatic KOT printing for this sale channel.";return `<article class="sales-channel-card">
        <div class="sales-channel-card-top"><div><h4>${esc(channel.label)}</h4><p>${channel.orderType === "Dine-in" ? "Dine-in / table flow" : "Takeaway / delivery flow"}</p></div><span class="sales-channel-badge">${channel.qrMenu ? "QR Menu" : "POS channel"}</span></div>
        <div class="sales-channel-kot-mode"><label for="saleChannelKotMode_${esc(channel.key)}">KOT printing</label><select id="saleChannelKotMode_${esc(channel.key)}" onchange="saveSalesChannelKotPrintMode('${esc(channel.key)}',this.value)">${kotOptions}</select><small>${kotHint}</small></div>
        <div class="sales-channel-bill-copies"><label for="saleChannelCopies_${esc(channel.key)}">Bill copies on order close</label><input id="saleChannelCopies_${esc(channel.key)}" type="number" min="0" max="20" step="1" value="${Math.min(20,Math.max(0,Number(channel.billCopies)||0))}" onchange="saveSalesChannelBillCopies('${esc(channel.key)}',this.value)"><small>0 skips automatic printing · up to 20 copies</small></div>
        ${isBuiltIn?'<div class="sales-channel-protected">Built-in channel · name and order flow are protected</div>':`<div class="sales-channel-actions"><button type="button" onclick="openSalesChannelModal('${esc(channel.key)}')">Edit</button><button type="button" onclick="deleteSalesChannel('${esc(channel.key)}')">Delete</button></div>`}
    </article>`;}).join("");
}
function openSalesChannelModal(key = "") {
    const channel = getSaleChannel(key);
    if(channel&&BUILT_IN_POS_CHANNEL_KEYS.has(channel.key)){showProfileToast("Built-in sale channels are protected.");return;}
    document.getElementById("salesChannelEditingKey").value = channel?.key || "";
    document.getElementById("salesChannelModalTitle").textContent = channel ? "Edit sale channel" : "Create sale channel";
    const nameInput = document.getElementById("salesChannelName");
    nameInput.value = channel?.label || "";
    const isBuiltInChannel = ["dine_in", "takeaway", "delivery", "online"].includes(channel?.key);
    nameInput.readOnly = isBuiltInChannel;
    nameInput.title = isBuiltInChannel ? "Built-in channel names are fixed." : "";
    const type = document.getElementById("salesChannelOrderType");
    type.value = channel?.orderType || "Takeaway";
    type.disabled = false;
    document.getElementById("salesChannelQrMenu").checked = channel?.qrMenu === true;
    document.getElementById("salesChannelModal").style.display = "flex";
}
function closeSalesChannelModal() { document.getElementById("salesChannelModal")?.style.setProperty("display", "none"); }
function salesChannelKeyFromLabel(label) {
    let key = String(label || "").trim().toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
    if (!/^[a-z]/.test(key)) key = "channel_" + key;
    return key.slice(0, 20);
}
async function persistSalesChannels(nextChannels) {
    const response = await api("/settings/sales-channels", { method: "PUT", body: JSON.stringify({ channels: nextChannels }) });
    if (response.settings) appSettings = { ...appSettings, ...response.settings };
    else appSettings.posSalesChannels = response.channels || nextChannels;
    delete appSettings.publicMenuHeroImages;
    syncPOSChannelsFromSettings();
    appSettings.posChannelPreferences = normalizePOSChannelPreferences(appSettings.posChannelPreferences);
    if (!getSaleChannel(selectedPOSChannelKey) || getSaleChannel(selectedPOSChannelKey).orderType !== orderType) {
        selectedPOSChannelKey = getPOSChannelPreferences()[orderType === "Dine-in" ? "tableView" : "newOrder"].defaultChannel;
    }
    renderSalesChannels();
    renderPOSPreferences();
    renderCustomerInfoRequirements();
    renderBillingSaleChannelOptions();
    renderBillingAdjustmentAppliesOptions();
    renderBillingAdjustmentSelectors();
    if (response.marketingDeals) marketingDeals = response.marketingDeals;
    await loadMenu();
    await loadMenuManagement();
    renderMarketingDeals();
    localStorage.setItem(settingsLocalStorageKey(), JSON.stringify(appSettings));
}
async function saveSalesChannelBillCopies(key, value) {
    const copies = Number(value);
    if (!Number.isInteger(copies) || copies < 0 || copies > 20) {
        showProfileToast("Choose between 0 and 20 bill copies.");
        renderSalesChannels();
        return;
    }
    const next = POS_CHANNELS.map(channel => channel.key === key ? { ...channel, billCopies: copies } : { ...channel });
    try {
        await persistSalesChannels(next);
        showProfileToast(`${getSaleChannel(key)?.label || "Sale channel"}: bill copies saved.`);
    } catch (error) {
        renderSalesChannels();
        showProfileToast(error.message || "Could not save bill copies.");
    }
}
async function saveSalesChannelKotPrintMode(key, value) {
    const channel=getSaleChannel(key);
    const allowed=channel?.qrMenu?["never","accepted"]:["never","save","checkout"];
    if(!channel||!allowed.includes(String(value||""))){showProfileToast("Choose a valid KOT printing option for this channel.");renderSalesChannels();return;}
    const next=POS_CHANNELS.map(entry=>entry.key===key?{...entry,kotPrintMode:value}:{...entry});
    try{await persistSalesChannels(next);showProfileToast(`${getSaleChannel(key)?.label||"Sale channel"}: KOT printing saved.`);}
    catch(error){renderSalesChannels();showProfileToast(error.message||"Could not save KOT printing.");}
}
async function saveSalesChannel() {
    const editingKey = document.getElementById("salesChannelEditingKey").value;
    if(editingKey&&BUILT_IN_POS_CHANNEL_KEYS.has(editingKey)){showProfileToast("Built-in sale channels are protected.");return;}
    const label = document.getElementById("salesChannelName").value.trim();
    const orderType = document.getElementById("salesChannelOrderType").value;
    const qrMenu = document.getElementById("salesChannelQrMenu").checked;
    if (!label || !["Dine-in", "Takeaway"].includes(orderType)) return alert("Enter a channel name and choose its order flow.");
    let key = editingKey || salesChannelKeyFromLabel(label);
    if (!editingKey) {
        if (!key) return alert("Enter a channel name that includes letters or numbers.");
        if (POS_CHANNELS.some(channel => channel.key === key)) key = `${key.slice(0, 14)}_${Date.now().toString(36).slice(-5)}`;
    }
    const next = editingKey
        ? POS_CHANNELS.map(channel => channel.key === editingKey ? { ...channel, label, orderType, qrMenu } : channel)
        : [...POS_CHANNELS, { key, label, orderType, qrMenu, billCopies: appSettings.autoPrint === true ? Number(appSettings.billCopies) || 0 : 0 }];
    if (!next.some(channel => channel.orderType === "Dine-in") || !next.some(channel => channel.orderType === "Takeaway")) return alert("Keep at least one Dine-in channel and one Takeaway / delivery channel active.");
    if (!next.some(channel => channel.qrMenu)) return alert("Keep at least one channel connected to the QR Menu.");
    try { closeSalesChannelModal(); await persistSalesChannels(next); showProfileToast("Sale channel saved and applied."); }
    catch (error) { alert(error.message || "Could not save the sale channel."); }
}
async function deleteSalesChannel(key) {
    const channel = getSaleChannel(key);
    if (!channel) return;
    if(BUILT_IN_POS_CHANNEL_KEYS.has(channel.key)){showProfileToast("Built-in sale channels cannot be deleted.");return;}
    if (!confirm(`Remove ${channel.label}? Items, discounts and deals assigned only to this channel will no longer be available there.`)) return;
    const next = POS_CHANNELS.filter(entry => entry.key !== key);
    if (!next.some(entry => entry.orderType === "Dine-in") || !next.some(entry => entry.orderType === "Takeaway")) return alert("Keep at least one Dine-in channel and one Takeaway / delivery channel active.");
    if (!next.some(entry => entry.qrMenu)) return alert("Connect another sale channel to the QR Menu before deleting this one.");
    try { await persistSalesChannels(next); showProfileToast("Sale channel removed."); }
    catch (error) { alert(error.message || "Could not remove the sale channel."); }
}
function updatePOSDefaultOptions(moduleKey) {
    const selected = [...document.querySelectorAll("[data-pos-module=\"" + moduleKey + "\"]:checked")].map(input => input.dataset.posChannel);
    if (moduleKey === "newOrder" && !selected.some(key => getSaleChannel(key)?.orderType === "Takeaway")) {
        const fallbackKey = POS_CHANNELS.find(channel => channel.orderType === "Takeaway")?.key;
        const fallback = document.getElementById("posChannel_newOrder_" + fallbackKey);
        if (fallback) fallback.checked = true;
        if (fallbackKey && !selected.includes(fallbackKey)) selected.push(fallbackKey);
    }
    if (!selected.length) {
        const fallbackType = moduleKey === "tableView" ? "Dine-in" : "Takeaway";
        const fallback = POS_CHANNELS.find(channel => channel.orderType === fallbackType)?.key;
        const input = document.getElementById("posChannel_" + moduleKey + "_" + fallback);
        if (input) input.checked = true;
        selected.push(input?.dataset.posChannel || "dine_in");
    }
    const select = document.getElementById("posDefault_" + moduleKey);
    if (!select) return;
    const prior = select.value;
    select.innerHTML = selected.map(key => {
        const channel = getSaleChannel(key);
        return channel ? "<option value=\"" + esc(key) + "\">" + esc(channel.label) + "</option>" : "";
    }).join("");
    select.value = selected.includes(prior) ? prior : selected[0];
}
function readPOSPreferencesFromForm() {
    const result = {};
    ["newOrder", "tableView"].forEach(moduleKey => {
        const channels = [...document.querySelectorAll("[data-pos-module=\"" + moduleKey + "\"]:checked")].map(input => input.dataset.posChannel);
        const fallback = POS_CHANNELS.find(channel => channel.orderType === (moduleKey === "tableView" ? "Dine-in" : "Takeaway"))?.key;
        const selectedChannels = channels.length ? channels : fallback ? [fallback] : [];
        const select = document.getElementById("posDefault_" + moduleKey);
        result[moduleKey] = { channels: selectedChannels, defaultChannel: selectedChannels.includes(select?.value) ? select.value : selectedChannels[0] };
    });
    return normalizePOSChannelPreferences(result);
}
async function loadSettings() {
    appSettings = {
        ...DEFAULT_APP_SETTINGS,
        restaurantName: currentUser?.business_name || DEFAULT_APP_SETTINGS.restaurantName,
        address: currentUser?.business_address || "",
        phone: currentUser?.business_phone || "",
        gstin: currentUser?.gstin || "",
        currency: currentUser?.currency || DEFAULT_APP_SETTINGS.currency
    };
    if (!currentUser?.business_id) {
        appSettings.paymentModes = normalizePaymentModes(appSettings.paymentModes);
        renderPaymentModeManager();
        renderTableAreas();
        return;
    }
    try {
        const local = JSON.parse(localStorage.getItem(settingsLocalStorageKey()) || "null");
        if (local && typeof local === "object") {
            delete local.publicMenuHeroImages;
            appSettings = { ...appSettings, ...local };
            if (!Object.prototype.hasOwnProperty.call(local, "totalRoundingMode")) appSettings.totalRoundingMode = local.roundTotals ? "nearest" : "none";
        }
    } catch (_) {}

    try {
        const saved = await api("/settings");
        if (saved && typeof saved === "object") {
            delete saved.publicMenuHeroImages;
            appSettings = { ...appSettings, ...saved };
            if (!Object.prototype.hasOwnProperty.call(saved, "totalRoundingMode")) appSettings.totalRoundingMode = saved.roundTotals ? "nearest" : "none";
        }
    } catch (error) {
        console.warn("Settings API unavailable:", error.message);
    }

    try {
        const printMode=await api("/kot-printing-mode");
        appSettings.printAllTicketsFromDevice=printMode.printAllTicketsFromDevice===true;
    }catch(error){
        console.warn("Counter ticket printing mode unavailable:",error.message);
    }

    // Migrate older local caches that kept QR hero data in general POS settings.
    delete appSettings.publicMenuHeroImages;
    const hadDuplicateMenuAccountCategories=menuAccountsHaveDuplicateCategories(appSettings.menuAccounts);
    appSettings.menuAccounts=normalizeMenuAccounts(appSettings.menuAccounts);
    if(hadDuplicateMenuAccountCategories){
        try{
            const saved=await api("/settings",{method:"PUT",body:JSON.stringify({menuAccounts:appSettings.menuAccounts})});
            if(Array.isArray(saved?.settings?.menuAccounts))appSettings.menuAccounts=normalizeMenuAccounts(saved.settings.menuAccounts);
        }catch(error){console.warn("Duplicate menu category assignments could not be cleaned up:",error.message);}
    }
    setText("menuAccountCount",appSettings.menuAccounts.length);
    renderBillingMenuAccountSelect();
    try { localStorage.setItem(settingsLocalStorageKey(), JSON.stringify(appSettings)); } catch (_) {}

    syncPOSChannelsFromSettings();
    appSettings.posChannelPreferences=normalizePOSChannelPreferences(appSettings.posChannelPreferences);
    appSettings.customerInfoRequirements=normalizeCustomerInfoRequirements(appSettings.customerInfoRequirements);
    appSettings.paymentModes = normalizePaymentModes(appSettings.paymentModes);
    appSettings.defaultPayment = preferredPaymentMethod();

    setSettingValue("settingRestaurantName", appSettings.restaurantName);
    setSettingValue("settingBusinessLegalName", appSettings.businessLegalName || "");
    setSettingValue("settingAddress", appSettings.address);
    setSettingValue("settingPhone", appSettings.phone);
    setSettingValue("settingGstin", appSettings.gstin);
    setSettingValue("settingFssai", appSettings.fssai || "");
    releaseImagePreviewUrl(pendingBusinessLogoUrl);
    pendingBusinessLogoUrl = null;
    pendingBusinessLogoBlob = null;
    businessLogoChanged = false;
    setImageUploadStatus("restaurantLogoUploadStatus", "", "");
    setRestaurantLogoPreview(currentUser?.logo_url || "");
    setSettingValue("settingHeader", appSettings.header);
    setSettingValue("settingFooter", appSettings.footer);
    setSettingValue("settingShowInvoice", appSettings.showInvoice);
    setSettingValue("settingShowCustomer", appSettings.showCustomer);
    setSettingValue("settingShowCustomerPhone", appSettings.showCustomerPhone);
    setSettingValue("settingShowOrder", appSettings.showOrder);
    setSettingValue("settingShowOrderType", appSettings.showOrderType);
    setSettingValue("settingShowTable", appSettings.showTable);
    setSettingValue("settingShowTimestamp", appSettings.showTimestamp);
    setSettingValue("settingShowGST", appSettings.showGST);
    setSettingValue("settingGstCalculationEnabled", appSettings.gstCalculationEnabled !== false);
    setSettingValue("settingShowPayment", appSettings.showPayment);
    setSettingValue("settingShowQR", appSettings.showQR);
    setSettingValue("settingUppercaseItems", appSettings.uppercaseItems);
    setSettingValue("settingWrapItems", appSettings.wrapItems);
    setSettingValue("settingPaperWidth", appSettings.paperWidth);
    setSettingValue("settingAutoPrint", appSettings.autoPrint);
    setSettingValue("settingAutoClose", appSettings.autoClose);
    setSettingValue("settingCurrency", appSettings.currency);
    setSettingValue("settingGstRate", appSettings.gstRate);
    setSettingValue("settingDefaultPayment", appSettings.defaultPayment);
    setSettingValue("settingOrderPrefix", appSettings.orderPrefix); setSettingValue("settingOrderSequenceStart", appSettings.orderSequenceStart || 1); setSettingValue("settingOrderNumberPadding", appSettings.orderNumberPadding || 4);
    setSettingValue("settingQrOrderPrefix", appSettings.qrOrderPrefix); setSettingValue("settingQrOrderSequenceStart", appSettings.qrOrderSequenceStart || 1); setSettingValue("settingQrOrderNumberPadding", appSettings.qrOrderNumberPadding || 4);
    setSettingValue("settingInvoicePrefix", appSettings.invoicePrefix); setSettingValue("settingInvoiceSequenceStart", appSettings.invoiceSequenceStart || 1); setSettingValue("settingInvoiceNumberPadding", appSettings.invoiceNumberPadding || 6);
    setSettingValue("settingNonChargeableReasons", normalizeNonChargeableReasons(appSettings.nonChargeableReasons || DEFAULT_NON_CHARGEABLE_REASONS).join("\n"));
    setSettingValue("settingCancellationReasons", normalizeCancellationReasons(appSettings.cancellationReasons || DEFAULT_CANCELLATION_REASONS).join("\n"));
    setSettingValue("settingDiscountReasons", normalizeDiscountReasons(appSettings.discountReasons ?? DEFAULT_DISCOUNT_REASONS).join("\n"));
    setSettingValue("settingAllowZeroAmount", appSettings.allowZeroAmount);
    setSettingValue("settingTotalRoundingMode", ["none", "nearest", "up", "down"].includes(appSettings.totalRoundingMode) ? appSettings.totalRoundingMode : appSettings.roundTotals ? "nearest" : "none");
    setSettingValue("settingLogoUrl", appSettings.logoUrl); setSettingValue("settingUpiId", appSettings.upiId); setSettingValue("settingReceiptFont", appSettings.receiptFont);
    setSettingValue("settingBillPrintFontSize", Math.min(24, Math.max(8, Math.round(Number(appSettings.billPrintFontSize) || 10))));
    setSettingValue("settingKotPrintFontSize", Math.min(24, Math.max(8, Math.round(Number(appSettings.kotPrintFontSize) || 12))));
    setSettingValue("settingKotPrintMode", ["never", "save", "checkout"].includes(appSettings.kotPrintMode) ? appSettings.kotPrintMode : appSettings.printKitchenOnOrder ? "checkout" : "never");
    setSettingValue("settingBillCopies", Math.min(20, Math.max(0, Number(appSettings.billCopies) || 0)));
    setSettingValue("settingEnableReceiptSound", appSettings.enableReceiptSound);
    setSettingValue("settingOpeningTime", appSettings.openingTime); setSettingValue("settingClosingTime", appSettings.closingTime); setSettingValue("settingDefaultOrderType", appSettings.defaultOrderType);
    setSettingValue("settingAllowOrderNotes", appSettings.allowOrderNotes); setSettingValue("settingShowItemNotes", appSettings.showItemNotes);
    setSettingValue("settingLowStockThreshold", appSettings.lowStockThreshold); setSettingValue("settingCustomerMessage", appSettings.customerMessage);
    setSettingValue("settingEnableNotifications", appSettings.enableNotifications); setSettingValue("settingEnableKOTSound", appSettings.enableKOTSound); setSettingValue("settingKOTAlertInterval", Math.min(60, Math.max(10, Number(appSettings.kotAlertInterval) || 10)));
    setSettingValue("settingQrCleanTableNotification", appSettings.qrCleanTableNotification !== false);
    setSettingValue("settingQrCleanTableSound", appSettings.qrCleanTableSound !== false);
    setSettingValue("settingQrCleanTableBuzzer", appSettings.qrCleanTableBuzzer === true);
    setSettingValue("settingQrCallWaiterNotification", appSettings.qrCallWaiterNotification !== false);
    setSettingValue("settingQrCallWaiterSound", appSettings.qrCallWaiterSound !== false);
    setSettingValue("settingQrCallWaiterBuzzer", appSettings.qrCallWaiterBuzzer === true);
    setSettingValue("settingSessionTimeout", appSettings.sessionTimeout);
    setSettingValue("settingAuditLog", appSettings.auditLog);
    setSettingValue("settingUiDensity", appSettings.uiDensity); setSettingValue("settingAccentLabel", appSettings.accentLabel); setSettingValue("settingLargeBilling", appSettings.largeBilling);
    setSettingValue("settingKOTEnabled", appSettings.kotEnabled !== false); setSettingValue("settingKOTDisabledBehavior", appSettings.kotDisabledBehavior || "hide");
    renderPaymentModeManager();
    renderPOSPreferences();
    renderCustomerInfoRequirements();
    renderSalesChannels();
    renderBillingSaleChannelOptions();
    renderBillingAdjustmentAppliesOptions();
    renderTableAreas();
    applyPermissionsToUI();
}

function setRestaurantLogoPreview(logoUrl) {
    const wrap = document.getElementById("settingRestaurantLogoPreviewWrap");
    const image = document.getElementById("settingRestaurantLogoPreview");
    const hasLogo = Boolean(String(logoUrl || "").trim());
    if (image) { image.src = hasLogo ? String(logoUrl) : ""; image.loading = "lazy"; image.decoding = "async"; }
    if (wrap) wrap.hidden = !hasLogo;
}

async function handleRestaurantLogoUpload(input) {
    const file=input?.files?.[0];
    if(!file)return;
    try{
        const blob=await optimizeImageForStorage(file,500,200*1024,200*1024);
        releaseImagePreviewUrl(pendingBusinessLogoUrl);
        pendingBusinessLogoBlob=blob;pendingBusinessLogoUrl=URL.createObjectURL(blob);businessLogoChanged=true;
        setImageUploadStatus('restaurantLogoUploadStatus',`Optimized · ${(blob.size/1024).toFixed(0)} KB · ready to upload when settings are saved`,'ready');
        setRestaurantLogoPreview(pendingBusinessLogoUrl);
    }catch(error){input.value='';setImageUploadStatus('restaurantLogoUploadStatus',error.message||'Could not read this logo image.','error');alert(error.message||'Could not read this logo image.');}
}
function removeRestaurantLogo() {
    releaseImagePreviewUrl(pendingBusinessLogoUrl);pendingBusinessLogoUrl='';pendingBusinessLogoBlob=null;businessLogoChanged=true;
    const input=document.getElementById('settingRestaurantLogoFile');if(input)input.value='';
    setImageUploadStatus('restaurantLogoUploadStatus','Logo will be removed when settings are saved.','ready');setRestaurantLogoPreview('');
}
function billBrandName(settings = appSettings) {
    const configuredName = String(settings?.restaurantName || "").trim();
    const businessName = String(currentUser?.business_name || "").trim();
    if ((!configuredName || /^slash\s+pos$/i.test(configuredName)) && businessName) return businessName;
    return configuredName || businessName || "SLASH POS";
}

function businessLogoUrl() {
    return String(appSettings?.businessLogoUrl || currentUser?.logo_url || appSettings?.logoUrl || "").trim();
}

function billingSettingsSnapshotForChannel(channelKey = selectedPOSChannelKey) {
    const channel = getSaleChannel(channelKey);
    const keys = ["restaurantName","businessLegalName","businessType","address","phone","gstin","fssai","header","footer","showInvoice","showCustomer","showCustomerPhone","showOrder","showOrderType","showTable","showTimestamp","showGST","showPayment","showQR","uppercaseItems","wrapItems","gstCalculationEnabled","currency","gstRate","paperWidth","autoPrint","autoClose","logoUrl","upiId","receiptFont","billPrintFontSize","kotPrintFontSize","customerMessage","showItemNotes","totalRoundingMode","roundTotals","designerShowNotes","designerShowInvoiceMeta","designerCompact","accentLabel","showPoweredByCafePilot"];
    const snapshot = {};
    keys.forEach(key => { if (Object.prototype.hasOwnProperty.call(appSettings || {}, key)) snapshot[key] = appSettings[key]; });
    snapshot.billCopies = Math.min(20, Math.max(0, Math.floor(Number(channel?.billCopies ?? (appSettings.autoPrint === true ? appSettings.billCopies : 0)) || 0)));
    snapshot.businessLogoUrl = businessLogoUrl();
    return snapshot;
}

function receiptTextWithBillingSnapshot(data, paperWidth) {
    const previous = appSettings;
    appSettings = { ...appSettings, ...(data?.billingSettingsSnapshot || data?.billing_settings_snapshot || {}) };
    try { return printerReceiptText(data, paperWidth); }
    finally { appSettings = previous; }
}

async function saveSettings() {
    const next = {
        restaurantName: readSettingValue("settingRestaurantName") || "SLASH POS",
        businessLegalName: readSettingValue("settingBusinessLegalName") || "",
        address: readSettingValue("settingAddress") || "",
        phone: readSettingValue("settingPhone") || "",
        gstin: readSettingValue("settingGstin") || "",
        fssai: readSettingValue("settingFssai") || "",
        header: readSettingValue("settingHeader") || "",
        footer: readSettingValue("settingFooter") || "Visit Again!\nThank you.",
        showInvoice: readSettingValue("settingShowInvoice"),
        showCustomer: readSettingValue("settingShowCustomer"),
        showCustomerPhone: readSettingValue("settingShowCustomerPhone"),
        showOrder: readSettingValue("settingShowOrder"),
        showOrderType: readSettingValue("settingShowOrderType"),
        showTable: readSettingValue("settingShowTable"),
        showTimestamp: readSettingValue("settingShowTimestamp"),
        showGST: readSettingValue("settingShowGST"),
        gstCalculationEnabled: readSettingValue("settingGstCalculationEnabled"),
        showPayment: readSettingValue("settingShowPayment"),
        showQR: readSettingValue("settingShowQR"),
        uppercaseItems: readSettingValue("settingUppercaseItems"),
        wrapItems: readSettingValue("settingWrapItems"),
        paperWidth: readSettingValue("settingPaperWidth") || "80",
        autoPrint: readSettingValue("settingAutoPrint"),
        autoClose: readSettingValue("settingAutoClose"),
        currency: readSettingValue("settingCurrency") || "₹",
        gstRate: Number(readSettingValue("settingGstRate")) || 0,
        defaultPayment: readSettingValue("settingDefaultPayment") || preferredPaymentMethod(),
        paymentModes: normalizePaymentModes(appSettings.paymentModes),
        orderPrefix: String(readSettingValue("settingOrderPrefix") ?? "ORD-").trim(),
        orderSequenceStart: Math.max(1, Math.floor(Number(readSettingValue("settingOrderSequenceStart")) || 1)),
        orderNumberPadding: Math.max(1, Math.min(12, Math.floor(Number(readSettingValue("settingOrderNumberPadding")) || 4))),
        qrOrderPrefix: String(readSettingValue("settingQrOrderPrefix") ?? "QR-").trim(),
        qrOrderSequenceStart: Math.max(1, Math.floor(Number(readSettingValue("settingQrOrderSequenceStart")) || 1)),
        qrOrderNumberPadding: Math.max(1, Math.min(12, Math.floor(Number(readSettingValue("settingQrOrderNumberPadding")) || 4))),
        invoicePrefix: String(readSettingValue("settingInvoicePrefix") ?? "INV-").trim(),
        invoiceSequenceStart: Math.max(1, Math.floor(Number(readSettingValue("settingInvoiceSequenceStart")) || 1)),
        invoiceNumberPadding: Math.max(1, Math.min(12, Math.floor(Number(readSettingValue("settingInvoiceNumberPadding")) || 6))),
        nonChargeableReasons: normalizeNonChargeableReasons(String(readSettingValue("settingNonChargeableReasons") || "").split(/\r?\n/)),
        cancellationReasons: normalizeCancellationReasons(String(readSettingValue("settingCancellationReasons") || "").split(/\r?\n/)),
        discountReasons: normalizeDiscountReasons(String(readSettingValue("settingDiscountReasons") || "").split(/\r?\n/)),
        allowZeroAmount: readSettingValue("settingAllowZeroAmount"),
        totalRoundingMode: readSettingValue("settingTotalRoundingMode") || "none",
        roundTotals: (readSettingValue("settingTotalRoundingMode") || "none") !== "none",
        logoUrl: readSettingValue("settingLogoUrl") || "", upiId: readSettingValue("settingUpiId") || "", receiptFont: readSettingValue("settingReceiptFont") || "Arial",
        billPrintFontSize: Math.min(24, Math.max(8, Math.round(Number(readSettingValue("settingBillPrintFontSize")) || 10))),
        kotPrintFontSize: Math.min(24, Math.max(8, Math.round(Number(readSettingValue("settingKotPrintFontSize")) || 12))),
        kotPrintMode: ["never", "save", "checkout"].includes(readSettingValue("settingKotPrintMode")) ? readSettingValue("settingKotPrintMode") : "never",
        printKitchenOnOrder: readSettingValue("settingKotPrintMode") === "checkout",
        billCopies: Math.min(20, Math.max(0, Math.floor(Number(readSettingValue("settingBillCopies")) || 0))),
        enableReceiptSound: readSettingValue("settingEnableReceiptSound"),
        openingTime: readSettingValue("settingOpeningTime") || "09:00", closingTime: readSettingValue("settingClosingTime") || "23:00", defaultOrderType: readSettingValue("settingDefaultOrderType") || "Takeaway",
        allowOrderNotes: readSettingValue("settingAllowOrderNotes"), showItemNotes: readSettingValue("settingShowItemNotes"), lowStockThreshold: Number(readSettingValue("settingLowStockThreshold")) || 0,
        customerMessage: readSettingValue("settingCustomerMessage") || "Thank you for visiting!", enableNotifications: readSettingValue("settingEnableNotifications"), enableKOTSound: readSettingValue("settingEnableKOTSound"), kotAlertInterval: Math.min(60, Math.max(10, Number(readSettingValue("settingKOTAlertInterval")) || 10)),
        qrCleanTableNotification: readSettingValue("settingQrCleanTableNotification") !== false,
        qrCleanTableSound: readSettingValue("settingQrCleanTableSound") !== false,
        qrCleanTableBuzzer: readSettingValue("settingQrCleanTableBuzzer") === true,
        qrCallWaiterNotification: readSettingValue("settingQrCallWaiterNotification") !== false,
        qrCallWaiterSound: readSettingValue("settingQrCallWaiterSound") !== false,
        qrCallWaiterBuzzer: readSettingValue("settingQrCallWaiterBuzzer") === true,
        sessionTimeout: Number(readSettingValue("settingSessionTimeout")) || 12, auditLog: readSettingValue("settingAuditLog"),
        uiDensity: readSettingValue("settingUiDensity") || "comfortable", accentLabel: readSettingValue("settingAccentLabel") || "", largeBilling: readSettingValue("settingLargeBilling"),
        kotEnabled: readSettingValue("settingKOTEnabled"), kotDisabledBehavior: readSettingValue("settingKOTDisabledBehavior") || "hide", posChannelPreferences: readPOSPreferencesFromForm(), customerInfoRequirements: readCustomerInfoRequirementsFromForm(), posSalesChannels: POS_CHANNELS.map(channel=>({...channel}))
    };

    appSettings = { ...appSettings, ...next };
    delete appSettings.publicMenuHeroImages;
    if (!currentOpenOrderId) {
        currentBillingPOSModuleKey = "newOrder";
        const defaultChannelKey = getPOSChannelPreferences().newOrder.defaultChannel;
        const defaultChannel = getSaleChannel(defaultChannelKey);
        selectedPOSChannelKey = defaultChannelKey;
        setOrderType(defaultChannel?.orderType || "Takeaway", true);
    } else {
        renderBillingSaleChannelOptions();
    }
    updateCart();
    localStorage.setItem(settingsLocalStorageKey(), JSON.stringify(appSettings));
    localStorage.setItem("cafeThermalPaperWidth", appSettings.paperWidth);

    let logoSaveError = "";
    if (businessLogoChanged) {
        try {
            if (pendingBusinessLogoBlob) {
                setImageUploadStatus("restaurantLogoUploadStatus", "Uploading logo…", "uploading");
                const uploaded = await uploadManagedImage("logo", null, pendingBusinessLogoBlob, "restaurantLogoUploadStatus");
                currentUser.logo_url = uploaded.imageUrl || "";
                setImageUploadStatus("restaurantLogoUploadStatus", `Uploaded · ${(uploaded.size / 1024).toFixed(0)} KB`, "success");
            } else {
                setImageUploadStatus("restaurantLogoUploadStatus", "Removing logo…", "uploading");
                await api("/image-storage/logo", { method: "DELETE" });
                currentUser.logo_url = "";
                setImageUploadStatus("restaurantLogoUploadStatus", "Logo removed.", "success");
            }
            releaseImagePreviewUrl(pendingBusinessLogoUrl);
            pendingBusinessLogoUrl = null;
            pendingBusinessLogoBlob = null;
            businessLogoChanged = false;
            setRestaurantLogoPreview(currentUser.logo_url);
        } catch (error) {
            logoSaveError = error.message || "The business logo could not be saved.";
            setImageUploadStatus("restaurantLogoUploadStatus", logoSaveError, "error");
        }
    }
    try {
        await api("/settings", { method: "PUT", body: JSON.stringify(appSettings) });
        showProfileToast(logoSaveError ? `Settings saved, but the logo was not updated: ${logoSaveError}` : "✓ Settings saved successfully.", true);
    } catch (error) {
        showProfileToast(logoSaveError ? `Settings saved locally, but the logo was not updated: ${logoSaveError}` : `Settings saved on this device, but server sync failed: ${error.message || "Please try again."}`, true);
    }
}

function resetSettings() {
    if (!confirm("Reset all settings to defaults?")) return;
    appSettings = {
        restaurantName: "SLASH POS", businessLegalName: "", address: "", phone: "", gstin: "", fssai: "",
        header: "Cafe Management System", footer: "Visit Again!\nThank you.",
        showInvoice: true, showCustomer: true, showCustomerPhone: true,
        showOrder: true, showOrderType: true, showTable: true, showTimestamp: true,
        showGST: true, showPayment: true, showQR: true, uppercaseItems: false, wrapItems: true,
        gstCalculationEnabled: true,
        paperWidth: "80", autoPrint: false, autoClose: true, currency: "₹", gstRate: 5,
        defaultPayment: STARTER_PAYMENT_MODES[0].name, paymentModes: normalizePaymentModes(STARTER_PAYMENT_MODES), orderPrefix: "ORD-", orderSequenceStart: 1, orderNumberPadding: 4,
        qrOrderPrefix: "QR-", qrOrderSequenceStart: 1, qrOrderNumberPadding: 4, invoicePrefix: "INV-", invoiceSequenceStart: 1, invoiceNumberPadding: 6,
        nonChargeableReasons: DEFAULT_NON_CHARGEABLE_REASONS.slice(),
        cancellationReasons: DEFAULT_CANCELLATION_REASONS.slice(),
        allowZeroAmount: false, roundTotals: false, totalRoundingMode: "none", logoUrl: "", upiId: "", receiptFont: "Arial", billPrintFontSize: 10, kotPrintFontSize: 12,
        printKitchenOnOrder: false, kotPrintMode: "never", billCopies: 1, enableReceiptSound: false, openingTime: "09:00", closingTime: "23:00",
        defaultOrderType: "Takeaway", allowOrderNotes: true, showItemNotes: true, lowStockThreshold: 5, customerInfoRequirements: {}, tableAreas: normalizeTableAreas(appSettings.tableAreas), menuAccounts: normalizeMenuAccounts(appSettings.menuAccounts),
        customerMessage: "Thank you for visiting!", enableNotifications: true, enableKOTSound: true, kotAlertInterval: 10,
        qrCleanTableNotification: true, qrCleanTableSound: true, qrCleanTableBuzzer: false,
        qrCallWaiterNotification: true, qrCallWaiterSound: true, qrCallWaiterBuzzer: false,
        sessionTimeout: 12, auditLog: false,
        uiDensity: "comfortable", accentLabel: "", largeBilling: false, kotEnabled: true, kotDisabledBehavior: "hide"
    };
    localStorage.setItem(settingsLocalStorageKey(), JSON.stringify(appSettings));
    applyPermissionsToUI();
    loadSettings();
}

// ==========================================
// CUSTOMERS
// ==========================================

async function loadCustomers() {
    try {
        currentCustomers = await api("/customers");
        filterCustomers(document.getElementById("customerSearch")?.value || "");
    } catch (error) {
        console.error("Customers failed:", error);
    }
}

function filterCustomers(query) {
    const tbody = document.getElementById("customersTableBody");
    if (!tbody) return;
    const term = String(query || "").trim().toLocaleLowerCase();
    const customers = Array.isArray(currentCustomers) ? currentCustomers : [];
    const matches = customers.filter(customer =>
        !term || String(customer.id || "").toLocaleLowerCase().includes(term) || String(customer.name || "").toLocaleLowerCase().includes(term)
    );
    if (!matches.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="customer-search-empty">' +
            (term ? "No customers match that name or ID." : "No customers found.") + '</td></tr>';
        return;
    }
    tbody.innerHTML = matches.map(customer => {
        const customerId = Number(customer.id);
        return "<tr>" +
            "<td>" + esc(customer.id) + "</td>" +
            "<td>" + esc(customer.name || "-") + "</td>" +
            "<td>" + esc(customer.phone || "-") + "</td>" +
            "<td>" + esc(customer.email || "-") + "</td>" +
            "<td>" + esc(formatPOSDateTime(customer.created_at)) + "</td>" +
            '<td><button type="button" class="customer-order-activity-btn" onclick="viewCustomerOrderActivity(' + customerId + ')">Customer activity</button> ' +
            '<button type="button" onclick="editCustomer(' + customerId + ')">✏️ Edit</button> ' +
            '<button type="button" onclick="deleteCustomer(' + customerId + ')">🗑️ Delete</button></td>' +
            "</tr>";
    }).join("");
}

async function viewCustomerOrderActivity(customerId) {
    if (!hasPermission("customers", "view")) return showProfileToast("You don’t have permission to view customers.");
    const modal = document.getElementById("customerOrderActivityModal");
    const list = document.getElementById("customerOrderActivityList");
    const title = document.getElementById("customerOrderActivityTitle");
    if (!modal || !list) return;
    modal.style.display = "flex";
    if (title) title.textContent = "Customer orders";
    list.innerHTML = '<p class="access-muted">Loading orders…</p>';
    try {
        const result = await api("/customers/" + Number(customerId) + "/order-activity");
        const customer = result.customer || {};
        const orders = Array.isArray(result.orders) ? result.orders : [];
        const totalOrders = Number.isFinite(Number(result.totalOrders)) ? Number(result.totalOrders) : orders.length;
        if (title) title.textContent = customer.name ? customer.name + " · Orders" : "Customer orders";
        const orderRows = orders.map(order =>
            '<article class="customer-order-simple-row"><span class="customer-order-simple-number">' +
            esc(order.order_number || (order.id ? "#" + order.id : "Order")) +
            '</span><strong class="customer-order-simple-amount">' + money(order.order_total || 0) + '</strong></article>'
        ).join("");
        list.innerHTML = '<div class="customer-order-summary"><span>Total orders</span><strong>' + totalOrders + '</strong></div>' +
            (orders.length
                ? '<div class="customer-order-simple-list" aria-label="Customer orders">' + orderRows + '</div>'
                : '<div class="orders-empty-state"><strong>No orders yet</strong><small>This customer has no orders on record.</small></div>');
    } catch (error) {
        list.innerHTML = '<p class="access-muted">Unable to load customer orders: ' + esc(error.message || "Please try again.") + '</p>';
    }
}

function closeCustomerOrderActivity() {
    const modal = document.getElementById("customerOrderActivityModal");
    if (modal) modal.style.display = "none";
}

function csvSafeCell(value){
    let text=String(value??"");
    if(typeof value!=="number"&&/^[\t\r ]*[=+\-@]/.test(text))text="'"+text;
    return '"'+text.replace(/"/g,'""')+'"';
}
function downloadCsvRows(filename,rows){
    const content="\uFEFF"+rows.map(row=>row.map(csvSafeCell).join(",")).join("\r\n");
    const url=URL.createObjectURL(new Blob([content],{type:"text/csv;charset=utf-8"}));
    const link=document.createElement("a");link.href=url;link.download=filename;document.body.appendChild(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function downloadCustomersCSV(){
    if(!hasPermission("customers","export"))return showProfileToast("You don’t have permission to export customers.");
    try{
        const customers=await api("/customers?export=1");
        const columns=[
            ["Customer ID","id"],["Name","name"],["Phone","phone"],["Email","email"],["GSTIN","gstin"],
            ["Birth date","birth_date"],["Address","address"],["City","city"],["State","state"],["Created at","created_at"]
        ];
        downloadCsvRows(`cafe-pos-customers-${getPOSDateKey()}.csv`,[
            columns.map(([label])=>label),
            ...((Array.isArray(customers)?customers:[]).map(customer=>columns.map(([,key])=>customer?.[key]??"")))
        ]);
        showProfileToast(`${customers.length} customer record${customers.length===1?"":"s"} downloaded.`);
    }catch(error){alert(error.message||"Could not download customer data.");}
}
function downloadReportTableCSV(bodyId,filename,label){
    if(!hasPermission("reports","export"))return showProfileToast("You don’t have permission to export reports.");
    const body=document.getElementById(bodyId),table=body?.closest("table");
    const headers=[...(table?.querySelectorAll("thead tr:last-child th")||[])].map(cell=>cell.innerText.replace(/\s+/g," ").trim());
    if(!body||!headers.length)return alert("This report table is not available yet.");
    const rows=[...body.querySelectorAll("tr")].map(row=>[...row.cells].map(cell=>cell.innerText.replace(/\s+/g," ").trim())).filter(row=>row.length===headers.length);
    downloadCsvRows(`${filename}-${getPOSDateKey()}.csv`,[headers,...rows]);
    showProfileToast(`${label} report downloaded.`);
}

function cacheBillingCustomer(customer) {
    if (!customer?.id) return;
    const current = Array.isArray(currentCustomers) ? currentCustomers : [];
    currentCustomers = [customer, ...current.filter(entry => Number(entry.id) !== Number(customer.id))];
}


function openCustomerForm() {

    const form =
        document.getElementById(
            "customerForm"
        );


    if (form) form.hidden = !form.hidden;

}


async function addCustomer() {

    const name =
        document.getElementById(
            "customerName"
        ).value.trim();


    const phone =
        document.getElementById(
            "customerPhone"
        ).value.trim();


    const email =
        document.getElementById(
            "customerEmail"
        ).value.trim();


    if (!name || !phone) {

        return alert(
            "Name and phone are required."
        );

    }


    try {

        await api(
            "/customers",
            {

                method: "POST",

                body: JSON.stringify({

                    name,
                    phone,
                    email

                })

            }
        );


        [
            "customerName",
            "customerPhone",
            "customerEmail"
        ]
        .forEach(function(id) {

            document.getElementById(
                id
            ).value = "";

        });


        document.getElementById("customerForm").hidden = true;


        await loadCustomers();

        await updateDashboard();


        showProfileToast("Customer added successfully.", true);


    } catch (error) {

        alert(error.message);

    }

}


async function editCustomer(id) {

    const customer =
        currentCustomers.find(
            function(item) {

                return item.id == id;

            }
        );


    if (!customer) {

        return;

    }


    const name =
        prompt(
            "Customer name:",
            customer.name
        );


    if (name === null) {

        return;

    }


    const phone =
        prompt(
            "Phone:",
            customer.phone
        );


    if (phone === null) {

        return;

    }


    const email =
        prompt(
            "Email:",
            customer.email || ""
        );


    if (email === null) {

        return;

    }


    try {

        await api(
            `/customers/${id}`,
            {

                method: "PUT",

                body: JSON.stringify({

                    name:
                        name.trim(),

                    phone:
                        phone.trim(),

                    email:
                        email.trim()

                })

            }
        );


        await loadCustomers();


        alert(
            "Customer updated! ✅"
        );


    } catch (error) {

        alert(error.message);

    }

}


async function deleteCustomer(id) {

    if (
        !confirm(
            "Delete this customer?"
        )
    ) {

        return;

    }


    try {

        await api(
            `/customers/${id}`,
            {
                method: "DELETE"
            }
        );


        await loadCustomers();

        await updateDashboard();


    } catch (error) {

        alert(error.message);

    }

}


// ==========================================
// PAYMENTS
// ==========================================

async function loadPayments() {

    try {

        currentPayments =
            await api("/payments");


        const tbody =
            document.getElementById(
                "paymentsTableBody"
            );


        if (!tbody) {

            return;

        }


        tbody.innerHTML = "";


        currentPayments.forEach(
            function(payment) {

                const tr =
                    document.createElement(
                        "tr"
                    );


                tr.innerHTML = `

                    <td>
                        ${payment.id}
                    </td>

                    <td>
                        ${esc(
                            payment.order_number
                        )}
                    </td>

                    <td>
                        ${money(
                            payment.amount
                        )}
                    </td>

                    <td>
                        ${esc(
                            payment.payment_method
                        )}
                    </td>

                    <td>
                        ${esc(
                            payment.payment_status
                        )}
                    </td>

                    <td>
                        ${esc(
                            payment.transaction_id ||
                            "-"
                        )}
                    </td>

                    <td>
                        ${formatPOSDateTime(
                            payment.created_at
                        )}
                    </td>

                `;


                tbody.appendChild(tr);

            }
        );


    } catch (error) {

        console.error(
            "Payments failed:",
            error
        );

    }

}


// ==========================================
// DASHBOARD
// ==========================================

let dashboardStatsRequestPending=false;
async function updateDashboard() {
    if(dashboardStatsRequestPending)return;
    dashboardStatsRequestPending=true;
    try {

        const stats =
            await api(
                "/dashboard/stats"
            );


        console.log(
            "📊 Dashboard data:",
            stats
        );


        const todaySales =
            getNumberValue(
                stats.todaySales,
                [
                    "today_sales",
                    "total_sales",
                    "sum"
                ]
            );


        const todayOrders =
            getNumberValue(
                stats.todayOrders,
                [
                    "today_orders",
                    "total_orders",
                    "count"
                ]
            );


        const customers =
            getNumberValue(
                stats.customers,
                [
                    "customers",
                    "customer_count",
                    "count"
                ]
            );


        const pendingOrders =
            getNumberValue(
                stats.pendingOrders,
                [
                    "pending_orders",
                    "count"
                ]
            );


        setText(
            "todaySales",
            money(todaySales)
        );


        setText(
            "todayOrders",
            todayOrders
        );


        setText(
            "customerCount",
            customers
        );


        setText(
            "pendingOrders",
            pendingOrders
        );


    } catch (error) {

        console.error(
            "❌ Dashboard failed:",
            error
        );

    } finally { dashboardStatsRequestPending=false; }

}

function stopDashboardAutoRefresh() {
    if (dashboardAutoRefreshTimer) {
        clearInterval(dashboardAutoRefreshTimer);
        dashboardAutoRefreshTimer = null;
    }
}

function startDashboardAutoRefresh() {
    stopDashboardAutoRefresh();
    dashboardAutoRefreshTimer = setInterval(() => {
        if (document.visibilityState === "visible" && currentUser && hasPermission("dashboard", "view") && document.getElementById("dashboard")?.classList.contains("active-page")) {
            const interval=notificationSocketConnected?300000:60000;
            if(Date.now()-dashboardLastAutoRefreshAt<interval)return;
            dashboardLastAutoRefreshAt=Date.now();
            updateDashboard().catch(error => console.warn("Dashboard refresh failed:", error.message));
        }
    }, 60000);
}


// ==========================================
// SALES & REPORTS
// ==========================================

// ==========================================
// CUSTOM REPORT DATE TOGGLE
// ==========================================

let salesAuditTransactions = [];
let salesAuditMissingInvoiceOrderIds = [];
const SALES_AUDIT_EXPORT_COLUMNS = [
    "Branch Name", "Branch Code", "BranchLabels", "Business Brand", "Business Date", "Invoice Number", "Customer TIN number/PAN no.", "Statement Number", "Invoice Date", "Sale Status", "Advance Order", "E-Invoice IRN Status", "E-Invoice IRN Number", "E-Invoice Remarks", "E-Invoice Customer TIN", "Amount Returned", "Return Payment Mode", "Fulfillment Status", "Invoice Type", "Order Number", "Offline Order Number", "Order Source", "Source Order Number", "Source Outlet Id", "Open Order Amount", "Gross Amount", "Discounts", "Direct Charge Amount", "Net Amount", "Other Charge Amount", "Taxes", "Rounding", "Tip", "Total", "Paid Amount", "Balance Due", "% Discount", "Tax paid by Aggregator", "Payment Modes", "Materials Cost", "Supplies Cost", "Channel", "Channel Label", "Session", "Label", "Tags", "Order Notes", "Resource Group Name", "Number of Items", "Total Quantity", "By Reservation", "Reservation Source", "Reservation Reference", "Number Of People", "Duration (Minutes)", "Number of Tickets", "Number of Modified Tickets", "Number of Cancelled Tickets", "Number of Bill Prints", "Modified After Print", "Modified After Close", "Change Logs After Print", "Bill Print Log", "Created Date", "Created By", "Closed By", "Sale By", "Delivery Mode", "Delivery By", "Delivery User ID", "Time to Accept", "Time to Prepare", "Time to Process", "Time to Assign", "Time to Rider Arrive", "Time to Dispatch", "Time to Deliver", "Time to Settle", "Time to Cancel", "Cancel/Void Date", "Cancel/Void By", "Reason For Cancel/Void/Non Chargeable", "Remarks for Cancel/Void/Non Chargeable", "Source Reason for Cancel/Void", "Customer Id", "Customer Name", "Company Name", "Customer Phone", "Phone Prefix", "Deliver To Contact", "Deliver To Phone", "Deliver To Phone Prefix", "Deliver To Address", "Delivery To Latitude", "Delivery To Longitude", "Last Update from Device", "Target Order Number", "Bill Link", "Warnings", "Source Customer Id", "Charges Amount (Initial)", "Charges Amount (Removed)", "Average Kitchen Prep Time (Minutes)", "Longest Kitchen Prep Time (Minutes)", "Kitchen Stations"
];

async function loadSalesAuditReport() {
    const status = document.getElementById("salesAuditStatus");
    const body = document.getElementById("salesAuditBody");
    const range = document.getElementById("reportDateFilter")?.value || "today";
    const from = document.getElementById("reportFromDate")?.value || "";
    const to = document.getElementById("reportToDate")?.value || "";
    if (range === "custom" && (!from || !to || from > to)) {
        if (status) status.textContent = "Choose a valid From and To date before loading the audit.";
        return;
    }
    const params = new URLSearchParams({ range });
    if (range === "custom") { params.set("from", from); params.set("to", to); }
    if (status) status.textContent = "Loading sale transactions…";
    if (body) body.innerHTML = '<tr><td colspan="18">Loading sales…</td></tr>';
    try {
        const result = await api(`/reports/sales-audit?${params.toString()}`);
        salesAuditTransactions = Array.isArray(result.transactions) ? result.transactions : [];
    salesAuditMissingInvoiceOrderIds = [...new Set(salesAuditTransactions
        .filter(row => !row.invoice_number && String(row.order_status || "").toLowerCase() === "completed")
        .map(row => Number(row.order_id))
        .filter(id => Number.isSafeInteger(id) && id > 0))];
        if (!body) return;
        body.innerHTML = salesAuditTransactions.length ? salesAuditTransactions.map(row => `
            <tr>
                <td>${esc(row.business_date ? formatPOSDateTime(row.business_date) : "-")}</td>
                <td>${esc(row.invoice_date ? formatPOSDateTime(row.invoice_date) : "-")}</td>
                <td>${esc(row.invoice_number || "-")}</td>
                <td><strong>${esc(row.order_number || `#${row.order_id}`)}</strong></td>
                <td>${esc(row.channel_label || row.order_type || "-")}${row.table_number ? ` · ${esc(row.table_number)}` : ""}</td>
                <td>${esc(row.customer_name || "-")}</td>
                <td>${esc(row.payment_modes || "-")}</td>
                <td>${money(row.subtotal)}</td>
                <td>${money(row.discount)}</td>
                <td>${money(row.service_charge)}</td>
                <td>${money(row.gst)}</td>
                <td>${money(row.bill_total)}</td>
                <td>${money(row.amount_collected)}</td>
                <td>${money(row.amount_due)}</td>
                <td>${row.average_prep_minutes == null ? "—" : `${Number(row.average_prep_minutes).toFixed(1)} min`}</td>
                <td>${row.longest_prep_minutes == null ? "—" : `${Number(row.longest_prep_minutes).toFixed(1)} min`}</td>
                <td>${esc(row.kitchen_stations || "—")}</td>
                <td>${esc(row.order_status || "-")}</td>
            </tr>`).join("") : '<tr><td colspan="18">No sale transactions found for this period.</td></tr>';
    if (status) {
        status.textContent = `${salesAuditTransactions.length} completed or voided transaction${salesAuditTransactions.length === 1 ? "" : "s"} loaded. Each order is one row; split payment methods are combined.`;
        if (salesAuditMissingInvoiceOrderIds.length) {
            const count = salesAuditMissingInvoiceOrderIds.length;
            const repairAction = hasPermission("payments", "create")
                ? ` <button type="button" class="secondary-button" onclick="repairMissingSalesAuditInvoices()">Create missing invoices (${count})</button>`
                : " Ask a manager with invoice permissions to create them.";
            status.innerHTML = `${count} completed sale${count === 1 ? " has" : "s have"} no invoice record.${repairAction}`;
        }
    }
        await loadKitchenPrepTimesReport({ range, from, to });
    } catch (error) {
        salesAuditTransactions = [];
        if (body) body.innerHTML = `<tr><td colspan="18">Unable to load audit: ${esc(error.message)}</td></tr>`;
        if (status) status.textContent = "The transaction audit could not be loaded.";
    }
}

async function repairMissingSalesAuditInvoices() {
    const orderIds = [...salesAuditMissingInvoiceOrderIds];
    if (!orderIds.length) return;
    if (!hasPermission("payments", "create")) return alert("Invoice permission is required to create the missing invoices.");
    if (!confirm(`Create invoice records for ${orderIds.length} completed sale${orderIds.length === 1 ? "" : "s"} missing one? Invoice dates will use the latest successful payment date when available.`)) return;
    let created = 0;
    const failed = [];
    for (const orderId of orderIds) {
        try {
            await api("/invoices", { method: "POST", body: JSON.stringify({ orderId }) });
            created += 1;
        } catch (error) {
            failed.push({ orderId, message: error.message || "Invoice creation failed" });
        }
    }
    if (created) showProfileToast(`${created} missing invoice${created === 1 ? "" : "s"} created.`);
    await loadSalesAuditReport();
    if (failed.length) {
        const status = document.getElementById("salesAuditStatus");
        if (status) status.textContent = `${created} invoices created; ${failed.length} failed. First error: ${failed[0].message}`;
    }
}

let kitchenPrepTimes = [];
function getSelectedSalesReportRange() {
    const range = document.getElementById("reportDateFilter")?.value || "today";
    const from = document.getElementById("reportFromDate")?.value || "";
    const to = document.getElementById("reportToDate")?.value || "";
    return { range, from, to };
}

async function loadKitchenPrepTimesReport(selection = getSelectedSalesReportRange()) {
    const status = document.getElementById("kitchenPrepTimesStatus");
    const body = document.getElementById("kitchenPrepTimesBody");
    const exportButton = document.querySelector(".sales-audit-prep [data-export-module='reports']");
    if (selection.range === "custom" && (!selection.from || !selection.to || selection.from > selection.to)) {
        if (status) status.textContent = "Choose a valid From and To date before loading kitchen prep times.";
        return;
    }
    const params = new URLSearchParams({ range: selection.range });
    if (selection.range === "custom") { params.set("from", selection.from); params.set("to", selection.to); }
    if (status) status.textContent = "Loading kitchen ticket timing…";
    if (body) body.innerHTML = '<tr><td colspan="11">Loading kitchen prep times…</td></tr>';
    try {
        const result = await api(`/reports/kitchen-prep-times?${params.toString()}`);
        kitchenPrepTimes = Array.isArray(result.tickets) ? result.tickets : [];
        if (exportButton) exportButton.hidden = !hasPermission("reports", "export");
        const stationFilter = document.getElementById("kitchenPrepStationFilter");
        if (stationFilter) {
            const selectedStation = stationFilter.value;
            const stations = [...new Set(kitchenPrepTimes.map(ticket => ticket.station_name || ticket.station || "Kitchen"))].sort((a, b) => a.localeCompare(b));
            stationFilter.innerHTML = '<option value="">All stations</option>' + stations.map(station => `<option value="${esc(station)}">${esc(station)}</option>`).join("");
            if (stations.includes(selectedStation)) stationFilter.value = selectedStation;
        }
        renderKitchenPrepTimesTable();
        if (status) status.textContent = `${kitchenPrepTimes.length} kitchen ticket item${kitchenPrepTimes.length === 1 ? "" : "s"} loaded by routed station.`;
    } catch (error) {
        kitchenPrepTimes = [];
        if (body) body.innerHTML = `<tr><td colspan="11">Unable to load prep times: ${esc(error.message || "Please try again.")}</td></tr>`;
        if (status) status.textContent = "Kitchen prep-time data could not be loaded.";
    }
}

function renderKitchenPrepTimesTable() {
    const body = document.getElementById("kitchenPrepTimesBody");
    if (!body) return;
    const query = String(document.getElementById("kitchenPrepItemFilter")?.value || "").trim().toLocaleLowerCase();
    const selectedStation = document.getElementById("kitchenPrepStationFilter")?.value || "";
    const visibleTickets = kitchenPrepTimes.filter(ticket => {
        const station = ticket.station_name || ticket.station || "Kitchen";
        const searchable = [ticket.order_number, ticket.order_id, ticket.item_name, station].some(value => String(value || "").toLocaleLowerCase().includes(query));
        return searchable && (!selectedStation || station === selectedStation);
    });
    body.innerHTML = visibleTickets.length ? visibleTickets.map(ticket => {
        const quantity = Number(ticket.quantity || 0);
        const cancelled = Number(ticket.cancelled_quantity || 0);
        const prepMinutes = ticket.prep_minutes == null ? "—" : `${Number(ticket.prep_minutes).toFixed(1)} min`;
        const elapsed = ticket.elapsed_minutes == null ? "—" : `${Number(ticket.elapsed_minutes).toFixed(1)} min`;
        return `<tr>
            <td><strong>${esc(ticket.order_number || `#${ticket.order_id}`)}</strong>${ticket.table_number ? `<small class="audit-order-status">${esc(ticket.order_type || "")} · ${esc(ticket.table_number)}</small>` : ""}</td>
            <td>#${Number(ticket.ticket_number || 1)}</td>
            <td>${esc(ticket.item_name || "Item")}${cancelled ? `<small class="audit-order-status">${cancelled} cancelled</small>` : ""}</td>
            <td>${esc(ticket.station_name || ticket.station || "Kitchen")}</td>
            <td>${quantity}</td>
            <td><span class="kitchen-prep-status is-${String(ticket.ticket_status || "pending").toLowerCase()}">${esc(ticket.ticket_status || "Pending")}</span></td>
            <td>${ticket.ticket_received_at ? esc(formatPOSDateTime(ticket.ticket_received_at)) : "—"}</td>
            <td>${ticket.prep_started_at ? esc(formatPOSDateTime(ticket.prep_started_at)) : "—"}</td>
            <td>${ticket.prep_completed_at ? esc(formatPOSDateTime(ticket.prep_completed_at)) : "—"}</td>
            <td><strong>${prepMinutes}</strong></td>
            <td>${elapsed}</td>
        </tr>`;
    }).join("") : `<tr><td colspan="11">${kitchenPrepTimes.length ? "No kitchen tickets match these filters." : "No kitchen tickets found in this period."}</td></tr>`;
}

function downloadKitchenPrepTimesCSV() {
    if (!hasPermission("reports", "export")) return showProfileToast("You don’t have permission to export reports.");
    if (!kitchenPrepTimes.length) return showProfileToast("Load kitchen prep times before downloading the CSV.");
    const columns = ["Order Number", "Ticket Number", "Item", "Station", "Quantity", "Cancelled Quantity", "Status", "Ticket Received (IST)", "Prep Started (IST)", "Ready (IST)", "Prep Time (Minutes)", "Elapsed Since Ticket (Minutes)"];
    const rows = kitchenPrepTimes.map(ticket => [
        ticket.order_number || `#${ticket.order_id}`, Number(ticket.ticket_number || 1), ticket.item_name || "Item",
        ticket.station_name || ticket.station || "Kitchen", Number(ticket.quantity || 0), Number(ticket.cancelled_quantity || 0),
        ticket.ticket_status || "Pending", formatPOSDateTime(ticket.ticket_received_at), formatPOSDateTime(ticket.prep_started_at),
        formatPOSDateTime(ticket.prep_completed_at), ticket.prep_minutes ?? "", ticket.elapsed_minutes ?? ""
    ]);
    downloadCsvRows(`kitchen-prep-time-${getPOSDateKey()}.csv`, [columns, ...rows]);
    showProfileToast("Kitchen prep-time report downloaded.");
}

let saleItemsByTransaction = [];
async function loadSaleItemsByTransactionReport() {
    const status = document.getElementById("saleItemsTransactionStatus");
    const body = document.getElementById("saleItemsTransactionBody");
    const exportButton = document.querySelector(".sale-items-transaction-box [data-export-module='reports']");
    const range = document.getElementById("reportDateFilter")?.value || "today";
    const from = document.getElementById("reportFromDate")?.value || "";
    const to = document.getElementById("reportToDate")?.value || "";
    if (range === "custom" && (!from || !to || from > to)) {
        if (status) status.textContent = "Choose a valid From and To date before loading item sales.";
        return;
    }
    const params = new URLSearchParams({ range });
    if (range === "custom") { params.set("from", from); params.set("to", to); }
    if (status) status.textContent = "Loading sold items…";
    if (body) body.innerHTML = '<tr><td colspan="12">Loading item sales…</td></tr>';
    try {
        const result = await api(`/reports/sale-items-by-transaction?${params.toString()}`);
        saleItemsByTransaction = Array.isArray(result.items) ? result.items : [];
        if (exportButton) exportButton.hidden = !hasPermission("reports", "export");
        if (!body) return;
        body.innerHTML = saleItemsByTransaction.length ? saleItemsByTransaction.map(row => `
            <tr>
                <td>${esc(row.transaction_date ? formatPOSDateTime(row.transaction_date) : "-")}</td>
                <td>${esc(row.invoice_number || "-")}</td>
                <td><strong>${esc(row.order_number || `#${row.order_id}`)}</strong></td>
                <td>${esc(row.channel_label || row.order_type || "-")}${row.table_number ? ` · ${esc(row.table_number)}` : ""}</td>
                <td>${esc(row.customer_name || "-")}</td>
                <td>${esc(row.item_name || "Item")}</td>
                <td>${esc(row.category || "-")}</td>
                <td>${Number(row.quantity || 0)}</td>
                <td>${money(row.unit_price)}</td>
                <td>${money(row.line_total)}</td>
                <td>${money(row.transaction_total)}</td>
                <td>${esc(row.payment_modes || "-")}</td>
            </tr>`).join("") : '<tr><td colspan="12">No completed item sales found for this period.</td></tr>';
        if (status) status.textContent = `${saleItemsByTransaction.length} sold item line${saleItemsByTransaction.length === 1 ? "" : "s"} loaded from completed transactions.`;
    } catch (error) {
        saleItemsByTransaction = [];
        if (body) body.innerHTML = `<tr><td colspan="12">Unable to load item sales: ${esc(error.message)}</td></tr>`;
        if (status) status.textContent = "The item-by-transaction report could not be loaded.";
    }
}

function downloadSaleItemsByTransactionCSV() {
    if (!hasPermission("reports", "export")) return showProfileToast("You don’t have permission to export reports.");
    if (!saleItemsByTransaction.length) return showProfileToast("Load item sales before downloading the CSV.");
    const columns = ["Transaction Date", "Invoice Number", "Order Number", "Channel", "Table", "Customer", "Item", "Category", "Quantity", "Unit Price", "Line Total", "Transaction Total", "Payment Modes"];
    const dateText = value => value ? formatPOSDateTime(value) : "";
    const rows = saleItemsByTransaction.map(row => [
        dateText(row.transaction_date), row.invoice_number || "", row.order_number || `#${row.order_id}`,
        row.channel_label || row.order_type || "", row.table_number || "", row.customer_name || "",
        row.item_name || "", row.category || "", Number(row.quantity || 0), Number(row.unit_price || 0),
        Number(row.line_total || 0), Number(row.transaction_total || 0), row.payment_modes || ""
    ]);
    const content = "\uFEFF" + [columns, ...rows].map(row => row.map(csvSafeCell).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `sale-items-by-transaction-${getPOSDateKey()}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function downloadSalesAuditCSV() {
    if(!hasPermission("reports","export"))return showProfileToast("You don’t have permission to export reports.");
    if (!salesAuditTransactions.length) return alert("Load sale transactions before downloading the audit.");
    const auditDate = value => value ? formatPOSDateTime(value) : "";
    const content = "\uFEFF" + [SALES_AUDIT_EXPORT_COLUMNS, ...salesAuditTransactions.map(row => {
        const values = {
            "Branch Name": row.business_name, "Branch Code": row.business_code, "Business Brand": row.business_name,
            "Business Date": auditDate(row.business_date), "Invoice Number": row.invoice_number, "Invoice Date": auditDate(row.invoice_date),
            "Customer TIN number/PAN no.": row.customer_gstin, "E-Invoice Customer TIN": row.customer_gstin,
            "Sale Status": row.order_status, "Fulfillment Status": row.order_status, "Order Number": row.order_number,
            "Order Source": row.public_tracking_token ? "QR Menu" : "POS", "Open Order Amount": 0,
            "Gross Amount": row.subtotal, "Discounts": row.discount, "Net Amount": row.net_amount,
            "Other Charge Amount": row.service_charge, "Taxes": row.gst, "Rounding": row.rounding_amount,
            "Total": row.bill_total, "Paid Amount": row.amount_collected, "Balance Due": row.amount_due,
            "% Discount": row.discount_percent, "Payment Modes": row.payment_modes,
            "Channel": row.sales_channel_key || row.order_type, "Channel Label": row.channel_label,
            "Tags": row.marketing_deal_name || row.discount_adjustment_name, "Order Notes": row.notes,
            "Resource Group Name": row.resource_group_names, "Number of Items": row.item_count,
            "Total Quantity": row.total_quantity, "Number Of People": row.pax,
            "Duration (Minutes)": row.duration_minutes, "Number of Tickets": row.number_of_tickets,
            "Modified After Print": row.modified_after_print, "Modified After Close": row.modified_after_close,
            "Change Logs After Print": row.changes_after_print, "Bill Print Log": auditDate(row.bill_printed_at),
            "Created Date": auditDate(row.created_at), "Created By": row.created_by, "Closed By": row.closed_by,
            "Sale By": row.created_by, "Delivery Mode": /deliver/i.test(String(row.order_type || "")) ? row.order_type : "",
            "Time to Accept": row.time_to_accept, "Time to Prepare": row.average_prep_minutes ?? row.time_to_prepare,
            "Customer Id": row.customer_id, "Customer Name": row.customer_name, "Customer Phone": row.customer_phone,
            "Deliver To Address": /deliver/i.test(String(row.order_type || "")) ? row.customer_address : "",
            "Reason For Cancel/Void/Non Chargeable": row.non_chargeable_reason || row.cancellation_reason,
            "Average Kitchen Prep Time (Minutes)": row.average_prep_minutes,
            "Longest Kitchen Prep Time (Minutes)": row.longest_prep_minutes,
            "Kitchen Stations": row.kitchen_stations
        };
        return SALES_AUDIT_EXPORT_COLUMNS.map(column => values[column] ?? "");
    })].map(row => row.map(csvSafeCell).join(",")).join("\r\n");
    const blobUrl = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = `sale-transaction-audit-${getPOSDateKey()}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
}

function toggleCustomReportDates() {

    const filter =
        document.getElementById("reportDateFilter");

    const fromDate =
        document.getElementById("reportFromDate");

    const toDate =
        document.getElementById("reportToDate");


    if (!filter || !fromDate || !toDate) {
        return;
    }


    if (filter.value === "custom") {

        fromDate.style.display = "inline-block";

        toDate.style.display = "inline-block";

    } else {

        fromDate.style.display = "none";

        toDate.style.display = "none";

    }

}

async function loadReports() {

    try {

        console.log("📊 Loading reports...");


        // ======================================
        // GET REPORT FILTER
        // ======================================

        const filterElement =
            document.getElementById("reportDateFilter");


        const filter =
            filterElement
                ? filterElement.value
                : "today";


        console.log(
            "📅 Report filter:",
            filter
        );


        // ======================================
        // GET CUSTOM DATES
        // ======================================

        const fromDateElement =
            document.getElementById("reportFromDate");


        const toDateElement =
            document.getElementById("reportToDate");


        const fromDate =
            fromDateElement
                ? fromDateElement.value
                : "";


        const toDate =
            toDateElement
                ? toDateElement.value
                : "";

        let queryString = "?range=" + encodeURIComponent(filter);

if (filter === "custom") {
    if (!fromDate || !toDate) {
        alert("Please select both From Date and To Date.");
        return;
    }

    queryString +=
        "&from=" + encodeURIComponent(fromDate) +
        "&to=" + encodeURIComponent(toDate);
}


  


        // ======================================
        // UPDATE REPORT LABELS
        // ======================================

        const salesLabel =
            document.getElementById(
                "reportSalesLabel"
            );


        const ordersLabel =
            document.getElementById(
                "reportOrdersLabel"
            );


        const paymentLabel =
            document.getElementById(
                "reportPaymentLabel"
            );


        const bestItemsLabel =
            document.getElementById(
                "reportBestItemsLabel"
            );
        
        const orderTypeLabel =
    document.getElementById(
        "reportOrderTypeLabel"
    );


        let periodText = "Today";


        if (filter === "yesterday") {

            periodText = "Yesterday";

        }


        else if (filter === "week") {

            periodText = "This Week";

        }


        else if (filter === "month") {

            periodText = "This Month";

        }


        else if (filter === "custom") {

            periodText =
                fromDate +
                " to " +
                toDate;

        }


        if (salesLabel) {

            salesLabel.textContent =
                "💰 " +
                periodText +
                " Sales";

        }


        if (ordersLabel) {

            ordersLabel.textContent =
                "🧾 " +
                periodText +
                " Orders";

        }


        if (paymentLabel) {

            paymentLabel.textContent =
                periodText +
                " payment collection";

        }


        if (bestItemsLabel) {

            bestItemsLabel.textContent =
                "Top 10 items sold - " +
                periodText;

        }

        if (orderTypeLabel) {
    orderTypeLabel.textContent =
        "Sales by order type - " +
        periodText;
}


        // ======================================
        // REPORT SUMMARY
        // ======================================

        const summary =
            await api(
                "/reports/summary" +
                queryString
            );

    

        console.log(
            "📊 Report summary:",
            summary
        );


        const totalSales =
            getNumberValue(
                summary.totalSales,
                [
                    "total_sales",
                    "today_sales",
                    "sum"
                ]
            );


        const totalOrders =
            getNumberValue(
                summary.totalOrders,
                [
                    "total_orders",
                    "today_orders",
                    "count"
                ]
            );


        const averageOrder =
            getNumberValue(
                summary.averageOrder,
                [
                    "average_order",
                    "avg_order"
                ]
            );


        const itemsSold =
            getNumberValue(
                summary.itemsSold,
                [
                    "items_sold",
                    "total_items",
                    "sum"
                ]
            );


        // ======================================
        // UPDATE SUMMARY CARDS
        // ======================================

        setText(
            "reportTodaySales",
            money(totalSales)
        );


        setText(
            "reportTodayOrders",
            totalOrders
        );


        setText(
            "reportAverageOrder",
            money(averageOrder)
        );


        setText(
            "reportItemsSold",
            itemsSold
        );


        // ======================================
        // SALES BY PAYMENT METHOD
        // ======================================

        const payments =
            await api(
                "/reports/payments" +
                queryString
            );


        console.log(
            "💳 Payment report:",
            payments
        );

        try{
            const salesSummaryReport=await api("/reports/sales-summary"+queryString);
            renderSalesSummaryReport(salesSummaryReport);
        }catch(summaryError){
            console.warn("Sales summary report failed:",summaryError.message);
            const salesSummaryBody=document.getElementById("reportSalesSummaryBody");
            if(salesSummaryBody)salesSummaryBody.innerHTML=`<tr><td colspan="2">Unable to load sales summary: ${esc(summaryError.message)}</td></tr>`;
        }


        const paymentBody =
            document.getElementById(
                "reportPaymentBody"
            );


        if (paymentBody) {

            paymentBody.innerHTML = "";


            if (
                !Array.isArray(payments) ||
                payments.length === 0
            ) {

                paymentBody.innerHTML = `
                    <tr>
                        <td colspan="3">
                            No sales for this period.
                        </td>
                    </tr>
                `;

            }

            else {

                payments.forEach(
                    function(payment) {

                        const row =
                            document.createElement(
                                "tr"
                            );


                        const paymentMethod =
                            payment.payment_method ??
                            payment.method ??
                            "Unknown";


                        const orders =
                            getNumberValue(
                                payment.orders,
                                [
                                    "count",
                                    "total_orders"
                                ]
                            );


                        const amount =
                            getNumberValue(
                                payment.amount,
                                [
                                    "total_amount",
                                    "sum"
                                ]
                            );


                        row.innerHTML = `

                            <td>
                                ${esc(paymentMethod)}
                            </td>

                            <td>
                                ${orders}
                            </td>

                            <td>
                                ${money(amount)}
                            </td>

                        `;


                        paymentBody.appendChild(
                            row
                        );

                    }
                );

            }

        }


        // ======================================
        // BEST SELLING ITEMS
        // ======================================

        const bestItems =
            await api(
                "/reports/best-items" +
                queryString
            );


        console.log(
            "🔥 Best selling items:",
            bestItems
        );


        const bestItemsBody =
            document.getElementById(
                "reportBestItemsBody"
            );


        if (bestItemsBody) {

            bestItemsBody.innerHTML = "";


            if (
                !Array.isArray(bestItems) ||
                bestItems.length === 0
            ) {

                bestItemsBody.innerHTML = `
                    <tr>
                        <td colspan="3">
                            No sales for this period.
                        </td>
                    </tr>
                `;

            }

            else {

                bestItems.forEach(
                    function(item) {

                        const row =
                            document.createElement(
                                "tr"
                            );


                        const itemName =
                            item.item_name ??
                            item.name ??
                            "Unknown";


                        const quantity =
                            getNumberValue(
                                item.quantity_sold,
                                [
                                    "quantity",
                                    "total_quantity",
                                    "sum"
                                ]
                            );


                        const revenue =
                            getNumberValue(
                                item.revenue,
                                [
                                    "total_revenue",
                                    "total_amount",
                                    "sum"
                                ]
                            );


                        row.innerHTML = `

                            <td>
                                ${esc(itemName)}
                            </td>

                            <td>
                                ${quantity}
                            </td>

                            <td>
                                ${money(revenue)}
                            </td>

                        `;


                        bestItemsBody.appendChild(
                            row
                        );

                    }
                );

            }

        }

                // ======================================
        // SALES BY CATEGORY
        // ======================================

        const categories =
            await api(
                "/reports/category" +
                queryString
            );


        console.log(
            "📊 Category report:",
            categories
        );


        const categoryBody =
            document.getElementById(
                "reportCategoryBody"
            );


        if (categoryBody) {

            categoryBody.innerHTML = "";


            if (
                !Array.isArray(categories) ||
                categories.length === 0
            ) {

                categoryBody.innerHTML = `
                    <tr>
                        <td colspan="3">
                            No sales for this period.
                        </td>
                    </tr>
                `;

            } else {

                categories.forEach(
                    function(category) {

                        const row =
                            document.createElement(
                                "tr"
                            );


                        const categoryName =
                            category.category ||
                            "Uncategorized";


                        const quantity =
                            getNumberValue(
                                category.quantity_sold,
                                [
                                    "quantity",
                                    "quantitySold",
                                    "total_quantity"
                                ]
                            );


                        const revenue =
                            getNumberValue(
                                category.revenue,
                                [
                                    "total_revenue",
                                    "amount",
                                    "sum"
                                ]
                            );


                        row.innerHTML = `
                            <td>
                                ${esc(categoryName)}
                            </td>

                            <td>
                                ${quantity}
                            </td>

                            <td>
                                ${money(revenue)}
                            </td>
                        `;


                        categoryBody.appendChild(
                            row
                        );

                    }
                );

            }

        }

                // ======================================
        // SALES BY ORDER TYPE
        // ======================================

        const orderTypes =
            await api(
                "/reports/order-type" +
                queryString
            );


        console.log(
            "🍽️ Order type report:",
            orderTypes
        );


        const orderTypeBody =
            document.getElementById(
                "reportOrderTypeBody"
            );


        if (orderTypeBody) {

            orderTypeBody.innerHTML = "";


            if (
                !Array.isArray(orderTypes) ||
                orderTypes.length === 0
            ) {

                orderTypeBody.innerHTML = `
                    <tr>
                        <td colspan="3">
                            No sales for this period.
                        </td>
                    </tr>
                `;

            } else {

                orderTypes.forEach(
                    function(orderType) {

                        const row =
                            document.createElement(
                                "tr"
                            );


                        const type =
                            orderType.order_type ||
                            "Unknown";


                        const orders =
                            Number(
                                orderType.orders || 0
                            );


                        const sales =
                            Number(
                                orderType.sales || 0
                            );


                        row.innerHTML = `
                            <td>
                                ${esc(type)}
                            </td>

                            <td>
                                ${orders}
                            </td>

                            <td>
                                ${money(sales)}
                            </td>
                        `;


                        orderTypeBody.appendChild(
                            row
                        );

                    }
                );

            }

        }

        // DAILY SALES

const dailySales =
    await api(
        "/reports/daily" +
        queryString
    );

console.log(
    "📅 Daily sales report:",
    dailySales
);

const dailyBody =
    document.getElementById(
        "reportDailyBody"
    );

if (dailyBody) {

    dailyBody.innerHTML = "";

    if (
        !Array.isArray(dailySales) ||
        dailySales.length === 0
    ) {

        dailyBody.innerHTML =
            `<tr>
                <td colspan="3">
                    No sales for this period.
                </td>
            </tr>`;

    } else {

        dailySales.forEach(
            function(day) {

                const row =
                    document.createElement(
                        "tr"
                    );

                const date =
                    day.sale_date || "-";

                const orders =
                    Number(
                        day.orders || 0
                    );

                const sales =
                    Number(
                        day.sales || 0
                    );

                row.innerHTML =
                    `<td>${esc(date)}</td>
                     <td>${orders}</td>
                     <td>${money(sales)}</td>`;

                dailyBody.appendChild(
                    row
                );

            }
        );

    }

}

// GST / TAX REPORT

const gstReport =
    await api(
        "/reports/gst" +
        queryString
    );

console.log(
    "🧾 GST report:",
    gstReport
);

const gstBody =
    document.getElementById(
        "reportGstBody"
    );

if (gstBody) {

    gstBody.innerHTML = "";

    if (!gstReport) {

        gstBody.innerHTML =
            `<tr>
                <td colspan="4">
                    No GST data for this period.
                </td>
            </tr>`;

    } else {

        const orders =
            Number(
                gstReport.orders || 0
            );

        const taxableSales =
            Number(
                gstReport.taxable_sales || 0
            );

        const gst =
            Number(
                gstReport.gst || 0
            );

        const totalSales =
            Number(
                gstReport.total_sales || 0
            );

        const row =
            document.createElement(
                "tr"
            );

        row.innerHTML =
            `<td>${orders}</td>
             <td>${money(taxableSales)}</td>
             <td>${money(gst)}</td>
             <td>${money(totalSales)}</td>`;

        gstBody.appendChild(row);

    }

}


    } catch (error) {

        console.error(
            "❌ Reports failed:",
            error
        );

        alert(
            "Failed to load reports: " +
            error.message
        );

    }

}



function salesSummaryReportRows(data){
    const summary=data?.summary||{},payments=Array.isArray(data?.payments)?data.payments:[],charges=Array.isArray(data?.chargeBreakdown)?data.chargeBreakdown:[];
    const notTracked="Not tracked";
    const paidTotal=payments.reduce((sum,payment)=>sum+Number(payment.amount||0),0);
    return [
        ["Gross Sales (Net Sales - Direct Charges + Discounts + Sales Return)",Number(summary.gross_sales||0)],
        ["Sales Return",notTracked],
        ["Discounts",-Number(summary.discounts||0)],
        ["Packaging charges (Direct Charges)",notTracked],
        ["Net Sales",Number(summary.net_sales||0)],
        ["Service charges (Indirect Charges)",Number(summary.service_charges||0)],
        ["Taxes",Number(summary.taxes||0)],
        ["Rounding",Number(summary.rounding||0)],
        ["Tip",notTracked],
        ["No. of people (PAX)",Number(summary.pax||0)],
        ["Total Gross Revenue",Number(summary.total_gross_revenue||0)],
        ["Payment Balance",Number(summary.payment_balance||0)],
        ["", ""],
        ["Cost of Goods Sold",notTracked],
        ["Materials",notTracked],
        ["Materials Audit",notTracked],
        ["Materials Voided",notTracked],
        ["Margin on Net Sales",notTracked],
        ["", ""],
        ["Payment Summary",paidTotal],
        ...payments.map(payment=>[String(payment.payment_method||"Unknown"),Number(payment.amount||0)]),
        ["", ""],
        ["Charge Total",Number(summary.service_charges||0)],
        ["", ""],
        ...charges.map(charge=>[String(charge.name||"Service charges (Indirect Charges)"),Number(charge.amount||0)])
    ];
}
function renderSalesSummaryReport(data){
    const body=document.getElementById("reportSalesSummaryBody");if(!body)return;
    body.innerHTML=salesSummaryReportRows(data).map(([description,total])=>description
        ?`<tr><td>${esc(description)}</td><td>${typeof total==="number"?money(total):esc(total)}</td></tr>`
        :'<tr class="sales-summary-spacer"><td></td><td></td></tr>').join("");
}
async function downloadSalesSummaryCSV(){
    if(!hasPermission("reports","export"))return showProfileToast("You don’t have permission to export reports.");
    try{
        const query=orderCategoryReportQuery(true,true);if(!query)return;
        const data=await api(`/reports/sales-summary?${query}`);
        downloadCsvRows(`cafe-pos-sales-summary-${getPOSDateKey()}.csv`,[["Description","Total"],...salesSummaryReportRows(data)]);
        showProfileToast("Sales summary report downloaded.");
    }catch(error){alert(error.message||"Could not download the sales summary.");}
}

window.exportCompleteReportCSV = function() {

    if(!hasPermission("reports","export"))return showProfileToast("You don’t have permission to export reports.");

    console.log("📊 Complete report export started.");

    function csvEscape(value) {
        return csvSafeCell(value);
    }

    function appendTable(title, headers, bodyId) {

        csv += title + "\r\n";
        csv += headers.map(csvEscape).join(",") + "\r\n";

        const body = document.getElementById(bodyId);

        if (!body) {
            csv += csvEscape("No data available") + "\r\n\r\n";
            return;
        }

        const rows = body.querySelectorAll("tr");
        let count = 0;

        rows.forEach(function(row) {

            const cells = row.querySelectorAll("td");

            if (cells.length >= headers.length) {

                const values = Array.from(cells)
                    .slice(0, headers.length)
                    .map(function(cell) {
                        return cell.textContent.replace(/\s+/g, " ").trim();
                    });

                csv += values.map(csvEscape).join(",") + "\r\n";
                count++;
            }
        });

        if (!count) {
            csv += csvEscape("No data available") + "\r\n";
        }

        csv += "\r\n";
    }

    let csv = "";

    const filter =
        document.getElementById("reportDateFilter")?.value || "today";

    const from =
        document.getElementById("reportFromDate")?.value || "";

    const to =
        document.getElementById("reportToDate")?.value || "";

    csv += csvEscape("SLASH POS COMPLETE REPORT") + "\r\n";
    csv += csvEscape("Report Range") + "," + csvEscape(filter) + "\r\n";

    if (from) {
        csv += csvEscape("From") + "," + csvEscape(from) + "\r\n";
    }

    if (to) {
        csv += csvEscape("To") + "," + csvEscape(to) + "\r\n";
    }

    csv += "\r\n";

    csv += "SALES SUMMARY\r\n";
    csv += "Metric,Value\r\n";

    const summary = [
        ["Total Sales", document.getElementById("reportTodaySales")?.innerText?.trim() || "0"],
        ["Total Orders", document.getElementById("reportTodayOrders")?.innerText?.trim() || "0"],
        ["Average Order", document.getElementById("reportAverageOrder")?.innerText?.trim() || "0"],
        ["Items Sold", document.getElementById("reportItemsSold")?.innerText?.trim() || "0"]
    ];

    summary.forEach(function(row) {
        csv += csvEscape(row[0]) + "," + csvEscape(row[1]) + "\r\n";
    });

    csv += "\r\n";

    appendTable(
        "SALES SUMMARY",
        ["Description", "Total"],
        "reportSalesSummaryBody"
    );

    appendTable(
        "PAYMENT BREAKDOWN",
        ["Payment Method", "Orders", "Amount"],
        "reportPaymentBody"
    );

    appendTable(
        "BEST SELLING ITEMS",
        ["Item", "Quantity Sold", "Revenue"],
        "reportBestItemsBody"
    );

    appendTable(
        "SALES BY CATEGORY",
        ["Category", "Quantity Sold", "Revenue"],
        "reportCategoryBody"
    );

    appendTable(
        "SALES BY ORDER TYPE",
        ["Order Type", "Orders", "Sales"],
        "reportOrderTypeBody"
    );

    appendTable(
        "DAILY SALES",
        ["Date", "Orders", "Sales"],
        "reportDailyBody"
    );

    appendTable(
        "GST / TAX REPORT",
        ["Orders", "Taxable Sales", "GST Collected", "Total Sales"],
        "reportGstBody"
    );

    appendTable(
        "SALE TRANSACTION AUDIT",
        ["Business date", "Invoice date", "Invoice number", "Order number", "Channel / table", "Customer", "Payment modes", "Gross", "Discount", "Other charges", "Taxes", "Total", "Paid", "Balance due", "Sale status"],
        "salesAuditBody"
    );

    appendTable(
        "DISCOUNTED ORDERS",
        ["Order", "Date", "Type", "Table", "Discount", "Discount Rule", "Payment", "Total"],
        "reportDiscountOrdersBody"
    );

    appendTable(
        "NON-CHARGEABLE ORDERS",
        ["Order", "Date", "Type", "Table", "Reason", "Order Value", "Payment"],
        "reportNonChargeableOrdersBody"
    );

    const blob = new Blob(
        ["\uFEFF", csv],
        { type: "text/csv;charset=utf-8;" }
    );

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download =
        "cafe-pos-complete-report.csv";

    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    setTimeout(function() {
        URL.revokeObjectURL(url);
    }, 500);

    console.log("✅ Complete report exported successfully.");
};


// ==========================================
// EXPORT DAILY SALES CSV
// ==========================================

window.exportReportsCSV = function () {

    if(!hasPermission("reports","export"))return showProfileToast("You don’t have permission to export reports.");

    console.log("Export CSV clicked");

    const table = document.getElementById("reportDailyBody");

    if (!table) {
        alert("Daily sales report not found.");
        return;
    }

    const rows = table.querySelectorAll("tr");

    if (rows.length === 0) {
        alert("No report data available.");
        return;
    }

    let csv = "Date,Orders,Sales\r\n";

    rows.forEach(function (row) {

        const cells = row.querySelectorAll("td");

        if (cells.length !== 3) {
            return;
        }

        const date = cells[0].innerText.trim();
        const orders = cells[1].innerText.trim();
        const sales = cells[2].innerText.trim();

        const safeDate = date.replace(/"/g, '""');
        const safeOrders = orders.replace(/"/g, '""');
        const safeSales = sales.replace(/"/g, '""');

        csv +=
            '"' +
            safeDate +
            '","' +
            safeOrders +
            '","' +
            safeSales +
            '"\r\n';
    });

    const blob = new Blob(
        ["\uFEFF", csv],
        {
            type: "text/csv;charset=utf-8;"
        }
    );

    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");

    link.href = url;
    link.download = "cafe-pos-daily-sales.csv";

    document.body.appendChild(link);

    link.click();

    document.body.removeChild(link);

    setTimeout(function () {
        URL.revokeObjectURL(url);
    }, 100);

    console.log("CSV exported successfully.");
};



// ==========================================
// STEP 15-19 FEATURE MODULES
// ==========================================

function focusBillingSearch(){document.getElementById('billingMenuSearch')?.focus();}
function clearBillingCart(){if(confirm('Clear all items from this bill?')){cart=[];updateCart();}}
function filterBillingMenu(value){const q=String(value||'').toLowerCase().trim();document.querySelectorAll('#new-order .food-card').forEach(card=>{card.style.display=(!q||card.textContent.toLowerCase().includes(q))?'':'none';});}

async function loadExpenses(){
  try{const q=new URLSearchParams();const f=document.getElementById('expenseFrom')?.value,t=document.getElementById('expenseTo')?.value;if(f)q.set('from',f);if(t)q.set('to',t);const [rows,sum,cats]=await Promise.all([api('/expenses?'+q.toString()),api('/expenses/summary?'+q.toString()),api('/expenses/categories')]);
    setText('expenseTotal',money(sum?.total?.total ?? sum?.total ?? 0));setText('expenseCount',sum?.count||0);window._expenseCategories=cats;const body=document.getElementById('expensesBody');if(!body)return;body.innerHTML=rows.length?rows.map(e=>`<tr><td>${esc(e.expense_date)}</td><td>${esc(e.category_name||'Uncategorised')}</td><td>${money(e.amount)}</td><td>${esc(e.payment_method)}</td><td>${esc(e.note||'')}</td><td>${esc(e.created_by_name||'-')}</td><td><button class="table-action-btn" onclick="deleteExpense(${e.id})">Delete</button></td></tr>`).join(''):'<tr><td colspan="7">No expenses found.</td></tr>';
  }catch(e){console.error(e);const b=document.getElementById('expensesBody');if(b)b.innerHTML=`<tr><td colspan="7">${esc(e.message)}</td></tr>`;}
}
function openExpenseModal(){renderPaymentModeOptions();const m=document.getElementById('expenseModal');if(m)m.style.display='flex';const d=document.getElementById('expenseDate');if(d&&!d.value)d.value=getPOSDateKey();loadExpenseCategories();}
function closeExpenseModal(){document.getElementById('expenseModal')?.style.setProperty('display','none');}
async function loadExpenseCategories(){try{const cats=await api('/expenses/categories');const s=document.getElementById('expenseCategory');if(s)s.innerHTML=cats.map(c=>`<option value="${c.id}">${esc(c.name)}</option>`).join('');}catch(e){}}
async function saveExpense(){try{const amount=Number(document.getElementById('expenseAmount')?.value||0);if(amount<=0)return alert('Enter a valid expense amount.');await api('/expenses',{method:'POST',body:JSON.stringify({categoryId:Number(document.getElementById('expenseCategory')?.value||0)||null,amount,paymentMethod:document.getElementById('expensePayment')?.value||preferredPaymentMethod(),expenseDate:document.getElementById('expenseDate')?.value||null,note:document.getElementById('expenseNote')?.value||''})});closeExpenseModal();document.getElementById('expenseAmount').value='';document.getElementById('expenseNote').value='';await loadExpenses();alert('Expense saved.');}catch(e){alert(e.message);}}
async function deleteExpense(id){if(!confirm('Delete this expense?'))return;try{await api('/expenses/'+id,{method:'DELETE'});await loadExpenses();}catch(e){alert(e.message);}}

async function loadLoyaltySettings(){try{const s=await api('/loyalty/settings');setSettingValue('loyaltyPointsPerCurrency',s.points_per_currency);setSettingValue('loyaltyCurrencyPerPoint',s.currency_per_point);setSettingValue('loyaltyMinRedeem',s.min_redeem_points);setSettingValue('loyaltyWelcome',s.welcome_points);setSettingValue('loyaltyEnabled',s.enabled);await loadLoyaltyCustomers();}catch(e){console.error(e);}}
async function saveLoyaltySettings(){try{await api('/loyalty/settings',{method:'PUT',body:JSON.stringify({pointsPerCurrency:Number(document.getElementById('loyaltyPointsPerCurrency')?.value||0),currencyPerPoint:Number(document.getElementById('loyaltyCurrencyPerPoint')?.value||1),minRedeemPoints:Number(document.getElementById('loyaltyMinRedeem')?.value||100),welcomePoints:Number(document.getElementById('loyaltyWelcome')?.value||0),enabled:document.getElementById('loyaltyEnabled')?.checked!==false})});alert('Loyalty settings saved.');}catch(e){alert(e.message);}}
async function loadLoyaltyCustomers(){try{const rows=await api('/customers');const s=document.getElementById('loyaltyCustomerSelect');if(s)s.innerHTML='<option value="">Select customer…</option>'+rows.map(c=>`<option value="${c.id}">${esc(c.name)} · ${esc(c.phone||'')}</option>`).join('');}catch(e){}}
async function loadSelectedLoyaltyCustomer(){const id=document.getElementById('loyaltyCustomerSelect')?.value;if(!id)return;try{const r=await api('/loyalty/customers/'+id);setText('loyaltyBalance',r.balance);const b=document.getElementById('loyaltyHistoryBody');if(b)b.innerHTML=r.history.length?r.history.map(h=>`<tr><td>${esc(formatPOSDateTime(h.created_at))}</td><td>${esc(h.transaction_type)}</td><td>${h.points>0?'+':''}${h.points}</td><td>${esc(h.note||'')}</td></tr>`).join(''):'<tr><td colspan="4">No loyalty transactions.</td></tr>';}catch(e){alert(e.message);}}


function saveInvoiceDesigner(){appSettings.accentLabel=document.getElementById('designerAccent')?.value||'';appSettings.logoUrl=document.getElementById('designerLogo')?.value||'';appSettings.receiptFont=document.getElementById('designerFontSize')?.value||'13';appSettings.designerShowNotes=document.getElementById('designerShowNotes')?.checked!==false;appSettings.designerShowInvoiceMeta=document.getElementById('designerShowInvoiceMeta')?.checked!==false;appSettings.designerCompact=document.getElementById('designerCompact')?.checked===true;localStorage.setItem(settingsLocalStorageKey(),JSON.stringify(appSettings));renderInvoiceDesignerPreview();api('/settings',{method:'PUT',body:JSON.stringify(appSettings)}).then(()=>alert('Invoice design saved.')).catch(()=>alert('Saved locally; server settings unavailable.'));}
function renderInvoiceDesignerPreview(){const p=document.getElementById('invoiceDesignerPreview');if(!p)return;const font=document.getElementById('designerFontSize')?.value||'13';const logo=businessLogoUrl()||document.getElementById('designerLogo')?.value||appSettings.logoUrl;const name=appSettings.restaurantName||'SLASH POS';p.innerHTML=`${logo?`<img src="${esc(logo)}" alt="logo" class="invoice-preview-logo">`:''}<div class="invoice-preview-name">${esc(name)}</div><div>${esc(document.getElementById('designerAccent')?.value||'Cafe Receipt')}</div><hr><div class="preview-row"><span>Invoice</span><b>INV-000123</b></div><div class="preview-row"><span>Order</span><b>ORD-00123</b></div><hr><div class="preview-line"><span>☕ Cappuccino ×2</span><b>₹240.00</b></div><div class="preview-line"><span>🥪 Sandwich ×1</span><b>₹180.00</b></div><hr><div class="preview-row"><span>Subtotal</span><span>₹420.00</span></div><div class="preview-row"><span>GST</span><span>₹21.00</span></div><div class="preview-row preview-total"><span>Total</span><b>₹441.00</b></div><p style="margin-top:12px">${esc(appSettings.customerMessage||'Thank you for visiting!')}</p>`;p.style.fontSize=font+'px';}

async function discoverWindowsPrinters(){
    const serviceUrl = window.CAFE_PRINT_SERVICE_URL || "http://127.0.0.1:18181";
    const select = document.getElementById("windowsPrinterSelect");
    const status = document.getElementById("windowsPrinterStatus");
    if(status) status.textContent = "Detecting Windows printers…";
    try {
        const response = await fetch(serviceUrl + "/printers", { cache: "no-store" });
        const result = await response.json();
        if(!response.ok) throw new Error(result.error || "Could not read Windows printers.");
        window.cafeWindowsPrinters = Array.isArray(result.printers) ? result.printers : [];
        if(select){
            select.innerHTML = '<option value="">Select a Windows printer…</option>' +
                window.cafeWindowsPrinters.map(function(p){
                    return '<option value="'+esc(p.name)+'">'+esc(p.name)+(p.status ? ' — '+esc(p.status) : '')+'</option>';
                }).join('');
        }
        if(status) status.textContent = window.cafeWindowsPrinters.length + " Windows printer(s) found.";
    } catch(e) {
        window.cafeWindowsPrinters = [];
        if(select) select.innerHTML = '<option value="">Printer service not connected</option>';
        if(status) status.textContent = "Can't reach the local printer service. Reopen the desktop POS app, or start the printer helper if you use the web version.";
    }
}

function useSelectedWindowsPrinter(){
    const select = document.getElementById("windowsPrinterSelect");
    const name = select?.value || "";
    if(!name) return;
    document.getElementById("printerName").value = name;
    showPrinterMessage("Selected Windows printer: " + name + ". Click Save Printer.");
}

function printerFormValue(id){return document.getElementById(id)?.value||""}
function showPrinterMessage(text,error=false){const el=document.getElementById("printerMessage");if(!el)return;el.textContent=text;el.classList.toggle("error",error)}
function togglePrinterFields(){const type=printerFormValue("printerType");document.getElementById("localPrinterFields").style.display=type==="local"?"block":"none";document.getElementById("networkPrinterFields").style.display=type==="network"?"grid":"none";document.getElementById("bluetoothPrinterFields").style.display=type==="bluetooth"?"block":"none";if(type==="local")discoverWindowsPrinters()}
function resetPrinterForm(){document.getElementById("printerForm")?.reset();document.getElementById("printerId").value="";document.getElementById("printerType").value="local";document.getElementById("printerPort").value="9100";document.getElementById("printerServiceUuid").value="000018f0-0000-1000-8000-00805f9b34fb";document.getElementById("printerCharacteristicUuid").value="00002af1-0000-1000-8000-00805f9b34fb";document.getElementById("printerFormTitle").textContent="Add Printer";togglePrinterFields()}
function renderPrinters(){const body=document.getElementById("printersBody");if(!body)return;const rows=window.cafePrinters||[];body.innerHTML=rows.map(function(p){const type=p.connection_type||"local";const address=type==="network"?esc(p.host)+":"+esc(p.port):type==="bluetooth"?esc(p.bluetooth_name||p.name):"Windows direct printing";const label=type==="network"?"Network / IP":type==="bluetooth"?"Bluetooth":"Local computer";return '<tr><td>'+esc(p.name)+'</td><td>'+label+'</td><td>'+address+'</td><td>'+esc(p.paper_width)+'mm</td><td>'+(p.is_default?'<span class="access-status active">Default</span>':'—')+'</td><td><div class="action-row"><button type="button" onclick="testPrinter('+Number(p.id)+')">Test</button><button type="button" class="cancel-btn" onclick="editPrinter('+Number(p.id)+')">Edit</button><button type="button" class="danger-btn" onclick="deletePrinter('+Number(p.id)+')">Delete</button></div></td></tr>'}).join("")||'<tr><td colspan="6">No printers saved for this business.</td></tr>'}
async function loadPrinters(){try{window.cafePrinters=await api("/printers");setText("printerCount",window.cafePrinters.length);renderPrinters();showPrinterMessage("");await discoverWindowsPrinters()}catch(e){window.cafePrinters=[];setText("printerCount",0);renderPrinters();showPrinterMessage(e.message,true);await discoverWindowsPrinters()}}
function editPrinter(id){const p=(window.cafePrinters||[]).find(function(x){return Number(x.id)===Number(id)});if(!p)return;document.getElementById("printerId").value=p.id;document.getElementById("printerName").value=p.name||"";document.getElementById("printerType").value=p.connection_type||"local";document.getElementById("printerHost").value=p.host||"";document.getElementById("printerPort").value=p.port||9100;document.getElementById("printerBluetoothName").value=p.bluetooth_name||"";document.getElementById("printerServiceUuid").value=p.service_uuid||"000018f0-0000-1000-8000-00805f9b34fb";document.getElementById("printerCharacteristicUuid").value=p.characteristic_uuid||"00002af1-0000-1000-8000-00805f9b34fb";document.getElementById("printerPaperWidth").value=p.paper_width||"80";document.getElementById("printerIsDefault").checked=Boolean(p.is_default);document.getElementById("printerFormTitle").textContent="Edit Printer";togglePrinterFields();document.getElementById("kot-groups").scrollIntoView({behavior:"smooth",block:"start"})}
async function savePrinter(){try{const id=printerFormValue("printerId");const type=printerFormValue("printerType");const selectedWindowsPrinter=type==="local"?(document.getElementById("windowsPrinterSelect")?.value||""):"";const printerName=(type==="local"&&selectedWindowsPrinter)?selectedWindowsPrinter:printerFormValue("printerName").trim();const body={name:printerName,connectionType:type,host:printerFormValue("printerHost").trim(),port:Number(printerFormValue("printerPort")||9100),bluetoothName:printerFormValue("printerBluetoothName").trim(),serviceUuid:printerFormValue("printerServiceUuid").trim(),characteristicUuid:printerFormValue("printerCharacteristicUuid").trim(),paperWidth:printerFormValue("printerPaperWidth")||"80",isDefault:document.getElementById("printerIsDefault").checked};const saved=await api(id?"/printers/"+id:"/printers",{method:id?"PUT":"POST",body:JSON.stringify(body)});const savedPrinter=saved.printer||{};const savedId=Number(savedPrinter.id||id||0);if(type==="bluetooth"&&pendingBluetoothPrinterPair?.deviceId&&savedId)rememberBluetoothPrinterDevice(savedId,pendingBluetoothPrinterPair.deviceId,pendingBluetoothPrinterPair.businessId);pendingBluetoothPrinterPair=null;showPrinterMessage("Printer saved.");resetPrinterForm();await loadPrinters();if(saved.printer)showPrinterMessage("Saved "+saved.printer.name+".")}catch(e){showPrinterMessage(e.message,true)}}
 async function deletePrinter(id){if(!confirm("Delete this saved printer?"))return;try{await api("/printers/"+id,{method:"DELETE"});forgetBluetoothPrinterDevice(id);await loadPrinters();showPrinterMessage("Printer deleted.")}catch(e){showPrinterMessage(e.message,true)}}
function printerReceiptText(data,paperWidth="80"){
    const width=paperWidth==="58"?32:48;
    const currency=appSettings.currency||"₹";
    const moneyValue=value=>currency+Number(value||0).toFixed(2);
    const clean=value=>String(value??"").replace(/[\u0000-\u001f\u007f]/g," ").trim();
    const items=Array.isArray(data.items)?data.items:[];
    const allocations=Array.isArray(data.paymentAllocations)?data.paymentAllocations:[];
    const taxBreakdown=Array.isArray(data.taxBreakdown)?data.taxBreakdown:buildBillTaxBreakdown(data.items,data.discount,data.gst);
    const allocationTotal=allocations.reduce((sum,payment)=>sum+Number(payment.amount||0),0);
    const amountCollected=allocations.length?allocationTotal:data.amountCollected===undefined?allocationTotal:Number(data.amountCollected||0);
    const amountDue=/non.?chargeable/i.test(String(data.paymentMethod||""))?0:Math.max(0,Math.round((Number(data.total||0)-amountCollected)*100)/100);
    const wrap=(value,limit=width)=>{const words=clean(value).split(/\s+/);const result=[];let line="";for(let word of words){while(word.length>limit){if(line)result.push(line);result.push(word.slice(0,limit));word=word.slice(limit);line="";}if(!word)continue;const next=line?line+" "+word:word;if(next.length>limit){if(line)result.push(line);line=word;}else line=next;}if(line)result.push(line);return result;};
    const pair=(label,value)=>{const right=String(value??"");const left=String(label||"");if(left.length+right.length+1<=width)return[left.padEnd(width-right.length)+right];return[...wrap(left),...wrap(right).map((line,index)=>index===0?line.padStart(width):line)];};
    const divider="-".repeat(width),lines=[];
    const add=(value)=>lines.push(...wrap(value));
    const center=(value)=>wrap(value).map(line=>line.padStart(Math.floor((width+line.length)/2)));
    const legalName=clean(appSettings.businessLegalName||"");
    center(billBrandName(appSettings)).forEach(line=>lines.push(line));
    if(legalName)center(legalName).forEach(line=>lines.push(line));
    wrap(appSettings.address||"").forEach(line=>lines.push(...center(line)));
    if(appSettings.phone)center("Phone: "+appSettings.phone).forEach(line=>lines.push(line));
    const customHeader=clean(appSettings.header||"");
    if(customHeader&&customHeader!=="Cafe Management System")customHeader.split(/\r?\n/).forEach(value=>center(value).forEach(line=>lines.push(line)));
    if(appSettings.gstin)center("GST#: "+appSettings.gstin).forEach(line=>lines.push(line));
    if(appSettings.fssai)center("FSSAI#: "+appSettings.fssai).forEach(line=>lines.push(line));
    center(data.isOpenOrder?"Order":"Invoice").forEach(line=>lines.push(line));
    if(data.tokenNumber)add("Token No: "+data.tokenNumber);
    add(data.customerName||"Guest");
    const customerCode=data.customerCode||(data.customerId?"#"+data.customerId:"");
    if(customerCode)add(customerCode);
    if(appSettings.showCustomer!==false){
        const customerDetails=[];
        const customerName=clean(data.customerName||data.customer_name||"");
        if(customerName&&customerName!=="Guest")customerDetails.push(customerName);
        const customerPhone=clean(data.customerPhone||data.customer_phone||"");
        if(customerPhone&&appSettings.showCustomerPhone!==false)customerDetails.push(customerPhone);
        const customerEmail=clean(data.customerEmail||data.customer_email||"");if(customerEmail)customerDetails.push(customerEmail);
        const customerGstin=clean(data.customerGstin||data.customer_gstin||"");if(customerGstin)customerDetails.push("GSTIN: "+customerGstin);
        const customerBirthDate=clean(data.customerBirthDate||data.customer_birth_date||"");if(customerBirthDate)customerDetails.push("DOB: "+customerBirthDate);
        const customerAddress=clean(data.customerAddress||data.customer_address||"");if(customerAddress)customerDetails.push(customerAddress);
        const customerCity=clean(data.customerCity||data.customer_city||"");if(customerCity)customerDetails.push(customerCity);
        const customerState=clean(data.customerState||data.customer_state||"");if(customerState)customerDetails.push(customerState);
        if(customerDetails.length)add("Customer: "+customerDetails.join(" · "));
    }
    lines.push(divider);
    const totalQty=items.reduce((sum,item)=>sum+Math.max(0,Number(item.quantity||0)),0);
    const invoiceLabel=data.isOpenOrder?(data.orderNumber||"-"):(data.invoiceNumber||data.orderNumber||"-");
    lines.push(...pair((data.isOpenOrder?"Order ":"Invoice ")+invoiceLabel,`${items.length} ${items.length===1?"item":"items"} (${totalQty} Qty)`));
    lines.push(...pair(data.date||formatPOSDateTime(),data.cashierName||""));
    const orderContext=[data.orderType,data.tableNumber?"Table "+data.tableNumber:"",Number(data.pax)>0?Number(data.pax)+" PAX":""].filter(Boolean).join(" · ");
    if(orderContext)add(orderContext);
    lines.push(divider);
    items.forEach((item,index)=>{
        const name=appSettings.uppercaseItems?clean(item.name||"-").toUpperCase():clean(item.name||"-");
        add((index+1)+". "+name);
        const qty=Number(item.quantity||0),price=Number(item.price||0),unit=clean(item.unit||"ea");
        const lineTotal=Number(item.lineTotal)>0||price===0?Number(item.lineTotal||0):qty*price;
        lines.push(...pair("  "+qty+" @ "+moneyValue(price)+"/"+unit,moneyValue(lineTotal)));
        if(Number(item.itemDiscountAmount||0)>0)add("  "+clean(item.itemDiscountName||"Item discount")+" -"+moneyValue(item.itemDiscountAmount));
        const options=formatItemOptionNames(item.options);if(options)add("  "+options);
    });
    lines.push(divider,...pair("Sub Total",moneyValue(data.subtotal||0)));
    if(Number(data.discount||0)>0)lines.push(...pair(data.discountName?"Discount · "+data.discountName:"Discount","-"+moneyValue(data.discount)));
    if(Number(data.serviceCharge||0)>0)lines.push(...pair(data.chargeName?"Charges · "+data.chargeName:"Charges",moneyValue(data.serviceCharge)));
    if(taxBreakdown.length){
        taxBreakdown.forEach(row=>lines.push(...pair(`${clean(row.component||"Tax")} ${formatBillTaxRate(row.rate)}% on ${moneyValue(row.taxableBase||0)}`,moneyValue(row.taxAmount))));
    }else if(Number(data.gst||0)>0)lines.push(...pair("GST",moneyValue(data.gst)));
    const roundedTotal=Number(data.total||0),rounding=Number(data.roundingAdjustment||0);
    lines.push(...pair("Bill Total",moneyValue(roundedTotal-rounding)),...pair("Bill Total (rounded)",moneyValue(roundedTotal)));
    if(!data.isOpenOrder){
        lines.push("Payment Summary");
        if(allocations.length)allocations.forEach(payment=>lines.push(...pair(String(payment.method||"Payment"),moneyValue(payment.amount||0))));
        else lines.push(...pair(data.paymentMethod||"Payment",moneyValue(amountCollected)));
        lines.push(...pair("Balance",moneyValue(amountDue)));
    }
    lines.push(divider);
    const footer=String(appSettings.footer||appSettings.customerMessage||"Visit Again!\nThank you.").replace("Thank You!\nVisit Again 😊","Visit Again!\nThank you.");
    footer.split(/\r?\n/).map(value=>value.trim()).filter(Boolean).forEach(value=>center(value).forEach(line=>lines.push(line)));
    return lines.filter(Boolean).join("\n")+"\n\n\n";
}
let pendingBluetoothPrinterPair=null;
function bluetoothPrinterDeviceStorageKey(printerId,businessId=currentUser?.business_id){return `cafeBluetoothPrinter:${Number(businessId||0)}:${Number(printerId||0)}`}
function rememberBluetoothPrinterDevice(printerId,deviceId,businessId=currentUser?.business_id){try{localStorage.setItem(bluetoothPrinterDeviceStorageKey(printerId,businessId),String(deviceId||""))}catch(_){}}
function readBluetoothPrinterDeviceId(printerId,businessId=currentUser?.business_id){try{return localStorage.getItem(bluetoothPrinterDeviceStorageKey(printerId,businessId))||""}catch(_){return ""}}
function forgetBluetoothPrinterDevice(printerId,businessId=currentUser?.business_id){try{localStorage.removeItem(bluetoothPrinterDeviceStorageKey(printerId,businessId))}catch(_){}}
function isBluetoothSelectionCancelled(error){return /user cancell?ed the requestdevice\(\) chooser|bluetooth.*selection.*cancell?ed/i.test(String(error?.message||error||""))}
function bluetoothSelectionMessage(error){return isBluetoothSelectionCancelled(error)?"Bluetooth selection was cancelled. Try again and choose the powered-on printer from the device list.":String(error?.message||error||"Bluetooth device selection failed.")}
function renderDesktopBluetoothDevices(payload={}){
    const picker=document.getElementById("desktopBluetoothPicker");
    const list=document.getElementById("desktopBluetoothDeviceList");
    const status=document.getElementById("desktopBluetoothStatus");
    if(!picker||!list||!status)return;
    picker.hidden=false;
    const devices=Array.isArray(payload.devices)?payload.devices:[];
    status.textContent=devices.length?`Found ${devices.length} nearby device${devices.length===1?"":"s"}. Select your printer.`:"Searching for nearby Bluetooth printers…";
    list.innerHTML=devices.length?devices.map(device=>`<button type="button" class="desktop-bluetooth-device" data-device-id="${esc(device.deviceId)}"><span class="desktop-bluetooth-device-mark" aria-hidden="true">ᛒ</span><span class="desktop-bluetooth-device-copy"><strong>${esc(device.deviceName||"Unnamed Bluetooth device")}</strong><small>Bluetooth device</small></span></button>`).join(""):'<div class="desktop-bluetooth-empty"><span aria-hidden="true">⌕</span><span>No devices found yet. Keep the printer on and in pairing mode.</span></div>';
    list.querySelectorAll(".desktop-bluetooth-device").forEach(button=>button.addEventListener("click",()=>{
        const deviceId=button.getAttribute("data-device-id")||"";
        if(!deviceId)return;
        window.cafePOSDesktop?.selectBluetoothDevice(deviceId);
        picker.hidden=true;
    }));
}
function setupDesktopBluetoothPicker(){
    const desktop=window.cafePOSDesktop;
    if(!desktop?.onBluetoothDevices)return;
    const picker=document.getElementById("desktopBluetoothPicker");
    const cancel=document.getElementById("desktopBluetoothCancel");
    const stopDevices=desktop.onBluetoothDevices(renderDesktopBluetoothDevices);
    const stopFinished=desktop.onBluetoothSelectionFinished(()=>{if(picker)picker.hidden=true;});
    cancel?.addEventListener("click",()=>{
        if(picker)picker.hidden=true;
        desktop.cancelBluetoothSelection();
    });
    picker?.addEventListener("keydown",event=>{
        if(event.key!=="Escape")return;
        event.preventDefault();
        if(picker)picker.hidden=true;
        desktop.cancelBluetoothSelection();
    });
    window.addEventListener("beforeunload",()=>{stopDevices?.();stopFinished?.();},{once:true});
}
async function sendBluetoothPrinterText(printer,text,center=true,printOptions={}){
    if(!navigator.bluetooth)throw new Error("Bluetooth printing is unavailable. Use a Windows Bluetooth printer or a browser with Bluetooth support.");
    const serviceUuid=printer.service_uuid||printer.serviceUuid||"000018f0-0000-1000-8000-00805f9b34fb";
    const characteristicUuid=printer.characteristic_uuid||printer.characteristicUuid||"00002af1-0000-1000-8000-00805f9b34fb";
    const name=String(printer.bluetooth_name||printer.bluetoothName||printer.name||"").trim();
    let device;
    if(window.cafePOSDesktop){
        if(typeof navigator.bluetooth.getDevices!=="function")throw new Error("Bluetooth silent printing is unavailable. Open Printer & KOT Groups, edit this printer, select it once with Bluetooth setup, and save it again.");
        const devices=await navigator.bluetooth.getDevices();
        const rememberedId=readBluetoothPrinterDeviceId(printer.id);
        device=rememberedId?devices.find(item=>item.id===rememberedId):null;
        if(!device){
            const normalizedName=name.toLocaleLowerCase();
            const matches=devices.filter(item=>normalizedName&&String(item.name||"").trim().toLocaleLowerCase()===normalizedName);
            if(matches.length===1){device=matches[0];rememberBluetoothPrinterDevice(printer.id,device.id);}
            else if(matches.length>1)throw new Error("More than one paired Bluetooth printer has this name. Edit this printer and select the correct device once.");
        }
        if(!device)throw new Error("This Bluetooth printer has not been paired with Slash on this computer. Open Printer & KOT Groups, edit the printer, select it once with Bluetooth setup, and save.");
    }else{
        const requestOptions=name?{filters:[{namePrefix:name}],optionalServices:[serviceUuid]}:{acceptAllDevices:true,optionalServices:[serviceUuid]};
        device=await navigator.bluetooth.requestDevice(requestOptions);
    }
    const server=await device.gatt.connect();
    try{
        const service=await server.getPrimaryService(serviceUuid);
        const characteristic=await service.getCharacteristic(characteristicUuid);
        const bytes=new TextEncoder().encode(text);
        const size=Math.min(24,Math.max(8,Math.round(Number(printOptions.fontSize)||10)));
        const scale=size<=12?1:size<=17?2:3;
        const format=[0x1b,0x40,0x1b,0x61,center?0x01:0x00,0x1d,0x21,(scale-1)<<4,0x1b,0x45,printOptions.bold===false?0x00:0x01];
        const reset=[0x1b,0x45,0x00,0x1d,0x21,0x00];
        const payload=new Uint8Array(format.length+bytes.length+reset.length+6);
        payload.set(format,0);
        payload.set(bytes,format.length);
        payload.set(reset,format.length+bytes.length);
        payload.set([0x0a,0x0a,0x0a,0x1d,0x56,0x00],format.length+bytes.length+reset.length);
        const writeChunk=chunk=>characteristic.writeValueWithoutResponse?characteristic.writeValueWithoutResponse(chunk):characteristic.writeValue(chunk);
        for(let i=0;i<payload.length;i+=20)await writeChunk(payload.slice(i,i+20));
    }finally{if(device.gatt.connected)device.gatt.disconnect();}
}
async function pairBluetoothFromForm(){
    try{
        if(!navigator.bluetooth)throw new Error("Bluetooth setup is unavailable in this desktop app. Update Slash and try again.");
        const serviceUuid=printerFormValue("printerServiceUuid")||"000018f0-0000-1000-8000-00805f9b34fb";
        const device=await navigator.bluetooth.requestDevice({acceptAllDevices:true,optionalServices:[serviceUuid]});
        const name=device.name||"Bluetooth Printer";
        pendingBluetoothPrinterPair={deviceId:device.id,businessId:Number(currentUser?.business_id||0)};
        document.getElementById("printerBluetoothName").value=name;
        if(!printerFormValue("printerName"))document.getElementById("printerName").value=name;
        showPrinterMessage("Selected "+name+". Save the printer to finish setup.");
    }catch(error){showPrinterMessage(bluetoothSelectionMessage(error),!isBluetoothSelectionCancelled(error));}
}
async function printLocalPrinterTest(name){
    try {
        if (window.cafePOSDesktop?.saveReceiptPdf && /microsoft print to pdf/i.test(name)) {
            const result = await window.cafePOSDesktop.saveReceiptPdf({
                kind: "test",
                receipt: "SLASH POS\nPRINTER TEST\n" + name + "\n" + formatPOSDateTime() + "\n\n\n"
            });
            if (!result?.success || !result.outputFile) throw new Error(result?.error || "Could not create the test PDF.");
            showPrinterMessage("Test PDF saved to " + result.outputFile);
            return;
        }
        if (window.cafePOSDesktop?.printReceipt) {
            const result = await window.cafePOSDesktop.printReceipt({
                printerName: name,
                receipt: "SLASH POS\nPRINTER TEST\n" + name + "\n" + formatPOSDateTime() + "\n\n\n",
                paperWidth: document.getElementById("printerPaperWidth")?.value || appSettings.paperWidth || "80"
            });
            if (!result?.success) throw new Error(result?.error || "Windows could not send the printer test.");
            showPrinterMessage("Test print sent to " + (result.printerName || name) + ".");
            return;
        }
        const serviceUrl = window.CAFE_PRINT_SERVICE_URL || "http://127.0.0.1:18181";
        const response = await fetch(serviceUrl + "/test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ printerName: name })
        });
        const result = await response.json().catch(function(){ return {}; });
        if (!response.ok) throw new Error(result.error || "Windows print service error.");
        showPrinterMessage(result.outputFile ? "Test PDF saved to " + result.outputFile : "Test print sent to " + name + ".");
    } catch(e) {
        const serviceUnavailable = e instanceof TypeError || /failed to fetch|econnrefused/i.test(String(e.message || ""));
        showPrinterMessage(serviceUnavailable
            ? "Can't connect to the local printer service. Reopen the desktop POS app and try again."
            : "Windows printer test failed: " + e.message, true);
    }
}
async function testPrinter(id){const printer=(window.cafePrinters||[]).find(function(p){return Number(p.id)===Number(id)});if(!printer)return;try{if(printer.connection_type==="local"){await printLocalPrinterTest(printer.name);return}if(printer.connection_type==="bluetooth"){await sendBluetoothPrinterText(printer,"SLASH POS PRINTER TEST\n"+printer.name+"\nConnection successful.\n\n\n");showPrinterMessage("Bluetooth test sent to "+printer.name+".");return}await api("/printers/"+id+"/test",{method:"POST"});showPrinterMessage("Network printer test sent.")}catch(e){showPrinterMessage(bluetoothSelectionMessage(e),!isBluetoothSelectionCancelled(e))}}
function orderCategoryReportQuery(includeExport = false, notify = false) {
    const range = document.getElementById("reportDateFilter")?.value || "today";
    const params = new URLSearchParams({ range });
    if (range === "custom") {
        const from = document.getElementById("reportFromDate")?.value || "";
        const to = document.getElementById("reportToDate")?.value || "";
        if (!from || !to) {
            if (notify) alert("Choose both the start and end dates for this report.");
            return null;
        }
        if (from > to) {
            if (notify) alert("The report start date must be before the end date.");
            return null;
        }
        params.set("from", from);
        params.set("to", to);
    }
    if (includeExport) params.set("export", "1");
    return params.toString();
}

async function loadOrderCategoryReports() {
    try {
        const query = orderCategoryReportQuery();
        if (!query) return;
        const data = await api("/reports/order-categories?" + query);
        const discounts = Array.isArray(data.discountOrders) ? data.discountOrders : [];
        const nonChargeable = Array.isArray(data.nonChargeableOrders) ? data.nonChargeableOrders : [];
        const discountBody = document.getElementById("reportDiscountOrdersBody");
        const nonChargeableBody = document.getElementById("reportNonChargeableOrdersBody");
        if (discountBody) discountBody.innerHTML = discounts.length
            ? discounts.map(order => '<tr><td>' + esc(order.order_number || ("#" + order.order_id)) + '</td><td>' + esc(order.created_at ? formatPOSDateTime(order.created_at) : "—") + '</td><td>' + esc(order.order_type || "—") + '</td><td>' + esc(order.table_number || "—") + '</td><td>' + money(order.discount) + '</td><td>' + esc(order.discount_name || "Discount") + '</td><td>' + esc(order.payment_method || "—") + '</td><td>' + money(order.total) + '</td></tr>').join("")
            : '<tr><td colspan="8">No discounted orders in this period.</td></tr>';
        if (nonChargeableBody) nonChargeableBody.innerHTML = nonChargeable.length
            ? nonChargeable.map(order => '<tr><td>' + esc(order.order_number || ("#" + order.order_id)) + '</td><td>' + esc(order.created_at ? formatPOSDateTime(order.created_at) : "—") + '</td><td>' + esc(order.order_type || "—") + '</td><td>' + esc(order.table_number || "—") + '</td><td>' + esc(order.reason || "Not recorded") + '</td><td>' + money(order.total) + '</td><td>' + esc(order.payment_method || "Non-chargeable") + '</td></tr>').join("")
            : '<tr><td colspan="7">No non-chargeable orders in this period.</td></tr>';
        const canExport = hasPermission("reports", "export");
        ["reportDiscountOrdersDownload", "reportNonChargeableOrdersDownload"].forEach(id => {
            const button = document.getElementById(id);
            if (button) button.hidden = !canExport;
        });
    } catch (error) {
        console.warn("Could not load discount and non-chargeable reports:", error.message);
        const discountBody = document.getElementById("reportDiscountOrdersBody");
        const nonChargeableBody = document.getElementById("reportNonChargeableOrdersBody");
        if (discountBody) discountBody.innerHTML = '<tr><td colspan="8">Could not load discounted orders.</td></tr>';
        if (nonChargeableBody) nonChargeableBody.innerHTML = '<tr><td colspan="7">Could not load non-chargeable orders.</td></tr>';
    }
}

async function downloadOrderCategoryReport(reportType) {
    if(!hasPermission("reports","export"))return showProfileToast("You don’t have permission to export reports.");
    try {
        const query = orderCategoryReportQuery(true, true);
        if (!query) return;
        const data = await api("/reports/order-categories?" + query);
        const reports = {
            discounts: {
                title: "Discounted Orders",
                rows: Array.isArray(data.discountOrders) ? data.discountOrders : [],
                columns: [["Order", order => order.order_number || ("#" + order.order_id)], ["Order ID", order => order.order_id], ["Date", order => order.created_at], ["Order Type", order => order.order_type], ["Table", order => order.table_number], ["Discount", order => order.discount], ["Discount Rule", order => order.discount_name], ["Payment", order => order.payment_method], ["Total", order => order.total]]
            },
            "non-chargeable": {
                title: "Non-chargeable Orders",
                rows: Array.isArray(data.nonChargeableOrders) ? data.nonChargeableOrders : [],
                columns: [["Order", order => order.order_number || ("#" + order.order_id)], ["Order ID", order => order.order_id], ["Date", order => order.created_at], ["Order Type", order => order.order_type], ["Table", order => order.table_number], ["Reason", order => order.reason || "Not recorded"], ["Order Value", order => order.total], ["Payment", order => order.payment_method]]
            }
        };
        const report = reports[reportType];
        if (!report) return;
        const csvValue = value => {
            let text = String(value ?? "");
            if (/^[=+@\-]/.test(text)) text = "'" + text;
            return '"' + text.replace(/"/g, '""') + '"';
        };
        const csv = ["\uFEFF" + report.columns.map(column => csvValue(column[0])).join(","), ...report.rows.map(row => report.columns.map(column => csvValue(column[1](row))).join(","))].join("\r\n");
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
        link.download = "cafe-pos-" + reportType + "-orders-" + getPOSDateKey() + ".csv";
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(link.href);
        showProfileToast(report.title + " report downloaded.");
    } catch (error) {
        alert(error.message || "Could not download this report.");
    }
}

let advancedReportData = null;
function toggleAdvancedReportCustomDates(){
    const range=document.getElementById("advancedReportRange")?.value;
    const fields=document.getElementById("advancedReportCustomDates");
    if(fields)fields.hidden=range!=="custom";
}
function advancedReportQuery(includeExport=false){
    const range=document.getElementById("advancedReportRange")?.value||"month";
    const params=new URLSearchParams({range});
    if(range==="custom"){
        const from=document.getElementById("advancedReportFrom")?.value||"";
        const to=document.getElementById("advancedReportTo")?.value||"";
        if(!from||!to)return alert("Choose both the start and end dates for this report."),null;
        if(from>to)return alert("The report start date must be before the end date."),null;
        params.set("from",from);params.set("to",to);
    }
    if(includeExport)params.set("export","1");
    return params.toString();
}
async function loadAdvancedReports(){
    try{
        const query=advancedReportQuery();
        if(!query)return;
        const r=await api('/reports/advanced?'+query);
        advancedReportData=r;
        const hourly=Array.isArray(r.hourly)?r.hourly:[], weekday=Array.isArray(r.weekday)?r.weekday:[], dayparts=Array.isArray(r.dayparts)?r.dayparts:[], customers=Array.isArray(r.customers)?r.customers:[], cancelled=Array.isArray(r.cancelled)?r.cancelled:[];
        const discounts=Array.isArray(r.discountOrders)?r.discountOrders:[], nonChargeable=Array.isArray(r.nonChargeableOrders)?r.nonChargeableOrders:[];
        setText('advancedExpenseTotal',money(r.expenseTotal));
        setText('advancedCancelledValue',money(cancelled.reduce((a,x)=>a+Number(x.value||0),0)));
        const hourlyBody=document.getElementById('advancedHourlyBody');
        const weekdayBody=document.getElementById('advancedWeekdayBody');
        const daypartBody=document.getElementById('advancedDaypartBody');
        const customersBody=document.getElementById('advancedCustomersBody');
        const cancelledBody=document.getElementById('advancedCancelledBody');
        const discountBody=document.getElementById('advancedDiscountBody');
        const nonChargeableBody=document.getElementById('advancedNonChargeableBody');
        if(hourlyBody)hourlyBody.innerHTML=hourly.length?hourly.map(x=>`<tr><td>${String(x.hour).padStart(2,'0')}:00</td><td>${x.orders}</td><td>${money(x.sales)}</td></tr>`).join(''):'<tr><td colspan="3">No data.</td></tr>';
        if(weekdayBody)weekdayBody.innerHTML=weekday.length?weekday.map(x=>`<tr><td>${esc(String(x.day||'').trim())}</td><td>${x.orders}</td><td>${money(x.sales)}</td></tr>`).join(''):'<tr><td colspan="3">No data.</td></tr>';
        if(daypartBody)daypartBody.innerHTML=dayparts.length?dayparts.map(x=>`<tr><td>${esc(x.daypart)}</td><td>${x.orders}</td><td>${money(x.sales)}</td></tr>`).join(''):'<tr><td colspan="3">No data.</td></tr>';
        if(customersBody)customersBody.innerHTML=customers.length?customers.map(x=>`<tr><td>${esc(x.customer)}</td><td>${x.orders}</td><td>${money(x.sales)}</td></tr>`).join(''):'<tr><td colspan="3">No data.</td></tr>';
        if(cancelledBody)cancelledBody.innerHTML=cancelled.length?cancelled.map(x=>`<tr><td>${esc(x.order_number||`#${x.order_id}`)}</td><td>${esc(x.action||'Cancelled')}</td><td>${esc(x.cancelled_at?formatPOSDateTime(x.cancelled_at):'-')}</td><td>${esc(x.reason||'Not recorded')}</td><td>${esc(x.cancelled_by_user_name||'Unknown user')}</td><td>${money(x.value)}</td></tr>`).join(''):'<tr><td colspan="6">No cancelled or voided orders in this period.</td></tr>';
        if(discountBody)discountBody.innerHTML=discounts.length?discounts.map(x=>`<tr><td>${esc(x.order_number||`#${x.order_id}`)}</td><td>${esc(x.created_at?formatPOSDateTime(x.created_at):'—')}</td><td>${esc(x.order_type||'—')}</td><td>${money(x.discount)}</td><td>${esc(x.discount_name||'Discount')}</td><td>${money(x.total)}</td><td>${esc(x.payment_method||'—')}</td></tr>`).join(''):'<tr><td colspan="7">No discounted orders in this period.</td></tr>';
        if(nonChargeableBody)nonChargeableBody.innerHTML=nonChargeable.length?nonChargeable.map(x=>`<tr><td>${esc(x.order_number||`#${x.order_id}`)}</td><td>${esc(x.created_at?formatPOSDateTime(x.created_at):'—')}</td><td>${esc(x.order_type||'—')}</td><td>${esc(x.reason||'Not recorded')}</td><td>${money(x.total)}</td><td>${esc(x.payment_method||'Non-chargeable')}</td></tr>`).join(''):'<tr><td colspan="6">No non-chargeable orders in this period.</td></tr>';
        const canExport=hasPermission('advanced_reports','export');
        ['downloadCancelledReport','downloadDiscountReport','downloadNonChargeableReport'].forEach(id=>{const button=document.getElementById(id);if(button)button.hidden=!canExport;});
        const warningBox=document.getElementById('advancedReportWarnings');
        if(warningBox) warningBox.textContent=(r.warnings||[]).length?`Some datasets were unavailable: ${(r.warnings||[]).join(' | ')}`:'';
    }catch(e){
        console.error("Advanced reports failed:",e);
        const warningBox=document.getElementById('advancedReportWarnings');
        if(warningBox) warningBox.textContent=e.message;
        // Keep the page usable even if an optional dataset fails.
        setText('advancedExpenseTotal',money(0)); setText('advancedCancelledValue',money(0));
    }
}

async function downloadAdvancedReport(reportType){
    if(!hasPermission("advanced_reports","export"))return showProfileToast("You don’t have permission to export advanced reports.");
    try{
        const query=advancedReportQuery(true);
        if(!query)return;
        const data=await api(`/reports/advanced?${query}`);
        const keys={
            'hourly-sales':{title:'Hourly Sales',rows:Array.isArray(data.hourly)?data.hourly:[],columns:[['Hour',x=>String(x.hour).padStart(2,'0')+':00'],['Orders',x=>x.orders],['Sales',x=>x.sales]]},
            'weekday-sales':{title:'Sales by Weekday',rows:Array.isArray(data.weekday)?data.weekday:[],columns:[['Weekday',x=>String(x.day||'').trim()],['Orders',x=>x.orders],['Sales',x=>x.sales]]},
            'daypart-sales':{title:'Sales by Daypart',rows:Array.isArray(data.dayparts)?data.dayparts:[],columns:[['Daypart',x=>x.daypart],['Orders',x=>x.orders],['Sales',x=>x.sales]]},
            'top-customers':{title:'Top Customers',rows:Array.isArray(data.customers)?data.customers:[],columns:[['Customer',x=>x.customer],['Orders',x=>x.orders],['Sales',x=>x.sales]]},
            cancelled:{title:'Cancelled & Voided Orders',rows:Array.isArray(data.cancelled)?data.cancelled:[],columns:[['Order',x=>x.order_number||`#${x.order_id}`],['Action',x=>x.action||'Cancelled'],['Order ID',x=>x.order_id],['Order Type',x=>x.order_type],['Table',x=>x.table_number],['Date',x=>x.cancelled_at],['Reason',x=>x.reason||'Not recorded'],['Action By',x=>x.cancelled_by_user_name||'Unknown user'],['Order Value',x=>x.value]]},
            discounts:{title:'Discounted Orders',rows:Array.isArray(data.discountOrders)?data.discountOrders:[],columns:[['Order',x=>x.order_number||`#${x.order_id}`],['Order ID',x=>x.order_id],['Date',x=>x.created_at],['Order Type',x=>x.order_type],['Table',x=>x.table_number],['Discount',x=>x.discount],['Discount Rule',x=>x.discount_name],['Payment',x=>x.payment_method],['Total',x=>x.total]]},
            'non-chargeable':{title:'Non-chargeable Orders',rows:Array.isArray(data.nonChargeableOrders)?data.nonChargeableOrders:[],columns:[['Order',x=>x.order_number||`#${x.order_id}`],['Order ID',x=>x.order_id],['Date',x=>x.created_at],['Order Type',x=>x.order_type],['Table',x=>x.table_number],['Reason',x=>x.reason||'Not recorded'],['Order Value',x=>x.total],['Payment',x=>x.payment_method]]}
        };
        const report=keys[reportType];
        if(!report)return;
        const csvValue=value=>{let text=String(value??'');if(/^[=+@\-]/.test(text))text="'"+text;return '"'+text.replace(/"/g,'""')+'"';};
        const csv=['\uFEFF'+report.columns.map(column=>csvValue(column[0])).join(','),...report.rows.map(row=>report.columns.map(column=>csvValue(column[1](row))).join(','))].join('\r\n');
        const link=document.createElement('a');
        link.href=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));
        link.download=`cafe-pos-${reportType}-${getPOSDateKey()}.csv`;
        document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(link.href);
        showProfileToast(`${report.title} report downloaded.`);
    }catch(error){alert(error.message||'Could not download this report.');}
}

async function loadDeploymentChecks(){try{const r=await api('/system/deployment-check');const box=document.getElementById('deploymentChecks');box.innerHTML=r.checks.map(c=>`<div class="deployment-check ${c.ok?'ok':'bad'}"><span>${c.ok?'✅':'⚠️'}</span><div><b>${esc(c.label)}</b><br><small>${esc(c.detail|| (c.ok?'Ready':'Needs attention'))}</small></div></div>`).join('');}catch(e){document.getElementById('deploymentChecks').textContent=e.message;}}
function downloadEnvTemplate(){const text=`NODE_ENV=production\nPORT=3000\nDATABASE_URL=postgresql://USER:PASSWORD@HOST:5432/DATABASE\nDATABASE_SSL_CA=\nDB_POOL_MAX=2\nCORS_ALLOWED_ORIGINS=https://your-pos-domain.example\nVAPID_PUBLIC_KEY=\nVAPID_PRIVATE_KEY=\nVAPID_SUBJECT=mailto:admin@example.com\nSUPPORT_USERNAME=\nSUPPORT_PASSWORD=\nPUBLIC_BUSINESS_REGISTRATION_ENABLED=false\n`;const blob=new Blob([text],{type:'text/plain'}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='.env.example';document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(a.href);}

let qrFeedbackDetailsPage = 1;
let qrFeedbackDetailsHasMore = false;
let qrFeedbackDetailsLoaded = false;
let qrFeedbackDashboardRequestPending = false;

function toggleQrFeedbackCustomDates() {
    const range = document.getElementById("qrFeedbackRange")?.value || "month";
    const custom = document.getElementById("qrFeedbackCustomDates");
    if (custom) custom.hidden = range !== "custom";
}

function qrFeedbackReportUrl(view = "summary", page = 1) {
    const params = new URLSearchParams();
    const range = document.getElementById("qrFeedbackRange")?.value || "month";
    params.set("range", range);
    if (range === "custom") {
        params.set("from", document.getElementById("qrFeedbackFrom")?.value || "");
        params.set("to", document.getElementById("qrFeedbackTo")?.value || "");
    }
    if (view === "details") {
        params.set("view", "details");
        params.set("page", String(Math.max(1, Number(page) || 1)));
    }
    return `/reports/qr-feedback?${params.toString()}`;
}

function renderQrFeedbackSummary(data) {
    const metrics = document.getElementById("qrFeedbackDashboardMetrics");
    const ratingBox = document.getElementById("qrFeedbackRatingBreakdown");
    const topicsBox = document.getElementById("qrFeedbackTopics");
    const count = Math.max(0, Number(data?.responseCount) || 0);
    const average = Math.max(0, Number(data?.averageRating) || 0);
    const positiveRate = Math.max(0, Math.min(100, Number(data?.positiveRate) || 0));
    if (metrics) metrics.innerHTML = `<div class="qr-feedback-metric"><span>Responses</span><strong>${count.toLocaleString()}</strong></div><div class="qr-feedback-metric"><span>Average rating</span><strong>${average.toFixed(1)} <small>/ 5</small></strong></div><div class="qr-feedback-metric"><span>4–5 star share</span><strong>${positiveRate}%</strong></div>`;

    const distribution = Array.isArray(data?.ratingDistribution) ? data.ratingDistribution : [];
    const maxRatingCount = Math.max(1, ...distribution.map((row) => Number(row.count) || 0));
    if (ratingBox) ratingBox.innerHTML = count
        ? [5, 4, 3, 2, 1].map((rating) => {
            const row = distribution.find((entry) => Number(entry.rating) === rating) || {};
            const ratingCount = Math.max(0, Number(row.count) || 0);
            const width = Math.round(ratingCount / maxRatingCount * 100);
            return `<div class="qr-feedback-rating-row"><span>${rating} ★</span><span class="qr-feedback-bar"><i style="width:${width}%"></i></span><strong>${ratingCount}</strong></div>`;
        }).join("")
        : '<p>No customer feedback in this date range yet.</p>';

    const categories = Array.isArray(data?.categories) ? data.categories : [];
    const maxMentions = Math.max(1, ...categories.map((row) => Number(row.mentions) || 0));
    const labels = { food: "Food", service: "Service", waiting_time: "Waiting time", order_accuracy: "Order accuracy", ambience: "Ambience", value: "Value" };
    if (topicsBox) topicsBox.innerHTML = categories.length
        ? categories.map((row) => {
            const mentions = Math.max(0, Number(row.mentions) || 0);
            const width = Math.round(mentions / maxMentions * 100);
            const key = String(row.category || "");
            return `<div class="qr-feedback-topic-row"><span>${esc(labels[key] || key)}</span><span class="qr-feedback-bar"><i style="width:${width}%"></i></span><strong>${mentions}</strong></div>`;
        }).join("")
        : '<p>No topic categories were selected in this period.</p>';
}

async function loadQrFeedbackDashboard(options = {}) {
    const panel = document.getElementById("qrFeedbackDashboard");
    if (!panel || !currentUser || !hasPermission("reports", "view")) {
        if (panel) panel.hidden = true;
        return;
    }
    panel.hidden = false;
    if (qrFeedbackDashboardRequestPending) return;
    const status = document.getElementById("qrFeedbackDashboardStatus");
    const button = panel.querySelector(".qr-feedback-dashboard-actions button");
    const reloadDetails = !document.getElementById("qrFeedbackDetails")?.hidden && qrFeedbackDetailsLoaded;
    qrFeedbackDashboardRequestPending = true;
    if (button) button.disabled = true;
    if (status) status.textContent = "Loading feedback summary…";
    try {
        const data = await api(qrFeedbackReportUrl());
        renderQrFeedbackSummary(data);
        const from = String(data.from || "");
        const to = String(data.to || "");
        if (status) status.textContent = `Showing ${from}${from && to && from !== to ? ` to ${to}` : ""} · Updated ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
        qrFeedbackDetailsPage = 1;
        qrFeedbackDetailsLoaded = false;
        if (reloadDetails) await loadQrFeedbackDetails(1, true);
    } catch (error) {
        if (status) status.textContent = error.message || "Could not load QR order feedback.";
    } finally {
        qrFeedbackDashboardRequestPending = false;
        if (button) button.disabled = false;
    }
}

async function loadQrFeedbackDetails(page = 1, quiet = false) {
    const entries = document.getElementById("qrFeedbackEntries");
    const status = document.getElementById("qrFeedbackDashboardStatus");
    const previous = document.getElementById("qrFeedbackPrevious");
    const next = document.getElementById("qrFeedbackNext");
    const pageLabel = document.getElementById("qrFeedbackPageLabel");
    const requestedPage = Math.max(1, Number(page) || 1);
    if (!entries) return;
    if (!quiet) entries.innerHTML = "<p>Loading feedback entries…</p>";
    if (previous) previous.disabled = true;
    if (next) next.disabled = true;
    try {
        const data = await api(qrFeedbackReportUrl("details", requestedPage));
        const rows = Array.isArray(data.feedback) ? data.feedback : [];
        qrFeedbackDetailsPage = Number(data.page) || requestedPage;
        qrFeedbackDetailsHasMore = data.hasMore === true;
        qrFeedbackDetailsLoaded = true;
        entries.innerHTML = rows.length ? rows.map((row) => {
            const tags = (Array.isArray(row.categories) ? row.categories : []).map((key) => esc(({ food: "Food", service: "Service", waiting_time: "Waiting time", order_accuracy: "Order accuracy", ambience: "Ambience", value: "Value" })[key] || key)).join(" · ");
            const when = row.created_at ? new Date(row.created_at).toLocaleString() : "";
            const comment = String(row.comment || "").trim();
            const followUp = String(row.follow_up || "").trim();
            const orderLabel = row.order_number || ("Order #" + row.order_id);
            const rating = Math.max(0, Math.min(5, Number(row.rating) || 0));
            const tagsHtml = tags ? '<p class="qr-feedback-entry-tags">' + tags + '</p>' : "";
            const commentHtml = comment ? '<p class="qr-feedback-entry-comment">' + esc(comment) + '</p>' : '<p class="qr-feedback-entry-muted">No written comment.</p>';
            const followUpHtml = followUp ? '<p class="qr-feedback-entry-followup"><strong>Follow-up:</strong> ' + esc(followUp) + '</p>' : "";
            return '<article class="qr-feedback-entry"><header><strong>' + esc(orderLabel) + '</strong><span>' + rating + ' ★</span><time>' + esc(when) + '</time></header>' + tagsHtml + commentHtml + followUpHtml + '</article>';
        }).join("") : '<p class="qr-feedback-empty">No customer feedback for this date range.</p>';
        if (previous) previous.disabled = qrFeedbackDetailsPage <= 1;
        if (next) next.disabled = !qrFeedbackDetailsHasMore;
        if (pageLabel) pageLabel.textContent = `Page ${qrFeedbackDetailsPage}`;
    } catch (error) {
        entries.innerHTML = `<p class="qr-feedback-empty">${esc(error.message || "Could not load feedback entries.")}</p>`;
        if (status) status.textContent = "Feedback entries could not be loaded. Try Refresh.";
    }
}

function toggleQrFeedbackDetails() {
    const panel = document.getElementById("qrFeedbackDetails");
    const button = document.getElementById("qrFeedbackDetailsToggle");
    if (!panel || !button) return;
    panel.hidden = !panel.hidden;
    button.setAttribute("aria-expanded", String(!panel.hidden));
    button.textContent = panel.hidden ? "Show feedback" : "Hide feedback";
    if (!panel.hidden && !qrFeedbackDetailsLoaded) loadQrFeedbackDetails(1);
}

function refreshQrFeedbackDashboard() {
    toggleQrFeedbackCustomDates();
    if (document.getElementById("qrFeedbackRange")?.value === "custom") {
        const from = document.getElementById("qrFeedbackFrom")?.value;
        const to = document.getElementById("qrFeedbackTo")?.value;
        const status = document.getElementById("qrFeedbackDashboardStatus");
        if (!from || !to) {
            if (status) status.textContent = "Choose both start and end dates for a custom range.";
            return;
        }
    }
    loadQrFeedbackDashboard();
}

// Keep all sales widgets exclusively on Dashboard and Reports by loading new pages only through their own hooks.
const baseShowPage = showPage;
showPage = function(pageName){ const requestedPage=pageName==='loyalty'?'marketing':pageName; baseShowPage(pageName); if(!currentUser)return; switch(requestedPage){case 'dashboard':loadQrFeedbackDashboard();loadQrMenuAnalyticsDashboard();break;case 'expenses':loadExpenses();break;case 'reports':showSalesReportView('overview');loadOrderCategoryReports();break;case 'advanced-reports':loadAdvancedReports();break;case 'marketing':loadMarketingDeals();loadMarketingPushCampaigns();loadBillingAdjustments();if(hasPermission('loyalty','view'))loadLoyaltySettings();break;case 'new-order':loadMarketingDeals();loadBillingAdjustments();break;} };

function setupDesktopWindowChrome(){
    const desktop=window.cafePOSDesktop;
    const titlebar=document.getElementById("desktopTitlebar");
    if(!desktop||!titlebar)return;
    document.body.classList.add("desktop-mode");
    titlebar.hidden=false;
    const brandMark=document.querySelector(".desktop-titlebar-mark");
    if(brandMark){
        const icon=document.createElement("img");
        icon.className=brandMark.className;
        icon.src=new URL("desktop/assets/cafe-pilot-icon.png",window.location.href).href;
        icon.alt="";
        icon.setAttribute("aria-hidden","true");
        brandMark.replaceWith(icon);
    }
    const maximizeButton=document.getElementById("desktopWindowMaximize");
    const renderWindowState=maximized=>{
        if(!maximizeButton)return;
        maximizeButton.setAttribute("aria-label",maximized?"Restore window":"Maximize window");
        maximizeButton.title=maximized?"Restore":"Maximize";
        maximizeButton.innerHTML=maximized
            ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5h7.5V11M11 5H4.5v7.5H12V5"/></svg>'
            : '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx=".5"/></svg>';
    };
    const bind=(id,action)=>document.getElementById(id)?.addEventListener("click",()=>Promise.resolve(action()).catch(error=>console.warn("Desktop window action failed:",error)));
    bind("desktopServerSettings",()=>desktop.openServerSettings());
    bind("desktopWindowMinimize",()=>desktop.minimizeWindow());
    bind("desktopWindowMaximize",()=>desktop.toggleMaximizeWindow());
    bind("desktopWindowClose",()=>desktop.closeWindow());
    Promise.resolve(desktop.getWindowState()).then(state=>renderWindowState(Boolean(state?.maximized))).catch(()=>{});
    const unsubscribe=desktop.onWindowStateChanged(renderWindowState);
    if(typeof unsubscribe==="function")window.addEventListener("beforeunload",unsubscribe,{once:true});
}
setupDesktopWindowChrome();
setupDesktopBluetoothPicker();

// ==========================================
// START APPLICATION
// ==========================================

window.addEventListener(
    "DOMContentLoaded",
    async function() {

        console.log("🚀 Slash POS started");
        await loadLoginBusinessWelcome();
        if (new URLSearchParams(window.location.search).get("view") === "register-business") {
            showRegisterBusiness();
        }

        // Settings are loaded after session validation.


        // ======================================
        // REPORT DATE FILTER
        // ======================================

        const reportFilter =
            document.getElementById(
                "reportDateFilter"
            );


        if (reportFilter) {

            reportFilter.addEventListener(
                "change",
                function() {

                    console.log(
                        "📅 Report filter changed:",
                        reportFilter.value
                    );


                    toggleCustomReportDates();

                }
            );

        }


        // ======================================
        // INITIAL REPORT DATE STATE
        // ======================================

        toggleCustomReportDates();
        toggleKOTCustomDates();
        setOrderType(appSettings.defaultOrderType || "Dine-in");


        // ======================================
        // INITIAL CART
        // ======================================

        updateCart();


        // ======================================
        // DEFAULT ORDER TYPE
        // ======================================

        setOrderType("Takeaway");


        // ======================================
        // LOAD APPLICATION DATA
        // ======================================

        await checkSession();

        console.log("✅ Slash POS initialized successfully");

    }
);

let tableQrMenuTables=[];
let tableQrMenuItems=[];
let tableQrMenuQrData=new Map();
let tableQrMenuPosterData=new Map();

function parseQrMenuBaseUrl(value){
    let parsed;
    try{parsed=new URL(String(value||"").trim()||window.location.origin);}
    catch(_){throw new Error("Enter a valid QR website address, for example https://your-cafe-domain.com");}
    if(!["http:","https:"].includes(parsed.protocol)||parsed.username||parsed.password||parsed.pathname!=="/"||parsed.search||parsed.hash)
        throw new Error("Enter only the website address, without a page path.");
    return parsed.origin;
}
function getQrMenuBaseUrl(){
    const input=document.getElementById("publicMenuBaseUrl");
    const fallback=restaurantMenuPublication?.publicBaseUrl||restaurantMenuPublication?.localNetworkUrl||window.location.origin;
    return parseQrMenuBaseUrl(input?.value||fallback);
}
function updateRestaurantMenuLinkPreview(){
    const url=document.getElementById("publicMenuUrl"),status=document.getElementById("publicMenuStatus"),hostNote=document.getElementById("publicMenuHostNote");
    if(!restaurantMenuPublication?.token)return;
    try{
        const base=getQrMenuBaseUrl(),parsed=new URL(base);
        if(url)url.value=base+"/restaurant/"+restaurantMenuPublication.token;
        if(hostNote){
            const secure=parsed.protocol==="https:";
            hostNote.hidden=secure;
            if(!secure){
                const loopback=["localhost","127.0.0.1","::1"].includes(parsed.hostname);
                hostNote.textContent=loopback
                    ?"This localhost link opens only on this computer. Use the suggested LAN address for phone ordering; Android app installation and push notifications need your live HTTPS website."
                    :"This address can work for phones on the same Wi-Fi. Android app installation and push notifications need your live HTTPS website.";
            }
        }
    }catch(error){if(status)status.textContent=error.message;}
}

function qrTableDisplayName(value){
    return String(value??"").trim();
}
function loadQrPosterImage(source){
    return new Promise((resolve,reject)=>{
        const image=new Image();
        image.onload=()=>resolve(image);
        image.onerror=()=>reject(new Error("Could not prepare the QR poster image."));
        image.src=source;
    });
}
async function createGenzTableQrPoster(table,qrDataUrl){
    const qrImage=await loadQrPosterImage(qrDataUrl);
    const canvas=document.createElement("canvas");
    canvas.width=1200;canvas.height=1600;
    const context=canvas.getContext("2d");
    if(!context)throw new Error("This browser cannot prepare the themed QR poster.");
    const roundedRect=(x,y,width,height,radius,color)=>{
        context.beginPath();context.moveTo(x+radius,y);context.arcTo(x+width,y,x+width,y+height,radius);context.arcTo(x+width,y+height,x,y+height,radius);context.arcTo(x,y+height,x,y,radius);context.arcTo(x,y,x+width,y,radius);context.closePath();context.fillStyle=color;context.fill();
    };
    context.fillStyle="#eee9f8";context.fillRect(0,0,canvas.width,canvas.height);
    roundedRect(30,30,1140,1540,58,"#25222f");
    context.globalAlpha=.16;context.fillStyle="#ff6cad";context.beginPath();context.arc(1090,180,210,0,Math.PI*2);context.fill();
    context.fillStyle="#d9fb55";context.beginPath();context.arc(105,1320,210,0,Math.PI*2);context.fill();context.globalAlpha=1;
    context.textAlign="center";context.textBaseline="middle";
    context.font="900 29px Arial, sans-serif";context.fillStyle="#e9e3f5";context.fillText("GOOD FOOD · NO GATEKEEPING",600,130);
    context.font="900 78px Arial, sans-serif";context.fillStyle="#fffaf1";context.fillText("Your next fave",600,260);
    context.fillStyle="#d9fb55";context.fillText("is one scan away ✦",600,350);
    context.font="700 27px Arial, sans-serif";context.fillStyle="#cec8dc";context.fillText("Scan the code. Pick your mood. We’ll make the good stuff.",600,425,1010);
    const tableLabel=qrTableDisplayName(table.table_number||table.id);
    context.font="900 26px Arial, sans-serif";
    const badgeWidth=Math.max(210,context.measureText(tableLabel).width+64);
    roundedRect((1200-badgeWidth)/2,466,badgeWidth,62,31,"#ff6cad");
    context.fillStyle="#25222f";context.fillText(tableLabel,600,497);
    roundedRect(190,560,820,820,38,"#ffffff");
    context.imageSmoothingEnabled=false;
    context.drawImage(qrImage,280,650,640,640);
    context.font="900 30px Arial, sans-serif";context.fillStyle="#25222f";context.fillText("SCAN · PICK · REPEAT",600,1442);
    const brand=String(appSettings.restaurantName||currentUser?.business_name||"YOUR CAFE").trim().toUpperCase();
    context.font="700 22px Arial, sans-serif";context.fillStyle="#d8d1e6";context.fillText(brand||"YOUR CAFE",600,1490,1000);
    return canvas.toDataURL("image/png");
}
tableQrMenuTables=[];
tableQrMenuItems=[];
tableQrMenuQrData=new Map();
let tableQrMenuHeroImages=[];

function renderQrHeroImages(unsaved=false){
    const grid=document.getElementById("qrHeroImageList"),note=document.getElementById("qrHeroImageNote"),count=document.getElementById("qrHeroImageCount"),uploadButton=document.getElementById("qrHeroUploadButton");
    if(!grid)return;
    if(count)count.textContent=tableQrMenuHeroImages.length+"/6";
    if(uploadButton)uploadButton.disabled=tableQrMenuHeroImages.length>=6;
    if(!tableQrMenuHeroImages.length){
        grid.innerHTML='<div class="qr-hero-empty">No cover photo added. The default cafe artwork will be shown.</div>';
    }else{
        grid.innerHTML=tableQrMenuHeroImages.map((image,index)=>'<article class="qr-hero-image-card"><img src="'+esc(image)+'" alt="QR menu cover image '+(index+1)+'" loading="lazy"><div class="qr-hero-image-card-footer"><span>Image '+(index+1)+'</span><div class="qr-hero-image-actions"><button type="button" '+(index===0?'disabled':'')+' title="Move image earlier" aria-label="Move image '+(index+1)+' earlier" onclick="moveQrHeroImage('+index+',-1)">↑</button><button type="button" '+(index===tableQrMenuHeroImages.length-1?'disabled':'')+' title="Move image later" aria-label="Move image '+(index+1)+' later" onclick="moveQrHeroImage('+index+',1)">↓</button><button type="button" class="qr-hero-remove" title="Remove image" aria-label="Remove image '+(index+1)+'" onclick="removeQrHeroImage('+index+')">×</button></div></div></article>').join("");
    }
    if(note)note.textContent=(unsaved?"Unsaved image changes — save them to update the guest menu. ":"")+"Add up to 6 JPG, PNG or WebP images, up to 200 KB each after compression. Use the arrows to choose their order.";
}

function moveQrHeroImage(index,direction){
    const target=index+direction;
    if(index<0||target<0||target>=tableQrMenuHeroImages.length)return;
    const [image]=tableQrMenuHeroImages.splice(index,1);
    tableQrMenuHeroImages.splice(target,0,image);
    renderQrHeroImages(true);
}

function removeQrHeroImage(index){
    if(index<0||index>=tableQrMenuHeroImages.length)return;
    tableQrMenuHeroImages.splice(index,1);
    renderQrHeroImages(true);
}

async function compressQrHeroImage(file){
    if(!["image/jpeg","image/png","image/webp"].includes(file.type))throw new Error(file.name+": choose a JPG, PNG or WebP image.");
    if(file.size>12*1024*1024)throw new Error(file.name+": choose an image smaller than 12 MB.");
    const bitmap=await createImageBitmap(file);
    try{
        const canvas=document.createElement("canvas"),context=canvas.getContext("2d",{alpha:false});
        if(!context)throw new Error("This browser cannot prepare the selected image.");
        let longest=Math.min(2000,Math.max(bitmap.width,bitmap.height)),quality=.86,encoded="";
        for(let attempt=0;attempt<32;attempt++){
            const scale=Math.min(1,longest/Math.max(bitmap.width,bitmap.height));
            canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
            context.fillStyle="#ffffff";context.fillRect(0,0,canvas.width,canvas.height);context.drawImage(bitmap,0,0,canvas.width,canvas.height);
            encoded=canvas.toDataURL("image/jpeg",quality);
            if(atob(encoded.slice(encoded.indexOf(",")+1)).length<=200*1024)return encoded;
            if(quality>.5)quality=Math.max(.48,quality-.08);else longest=Math.max(320,Math.floor(longest*.82));
        }
        throw new Error(file.name+": could not resize this image enough. Choose a smaller image.");
    }finally{bitmap.close?.();}
}

async function addQrHeroImages(input){
    const files=[...(input?.files||[])],available=Math.max(0,6-tableQrMenuHeroImages.length),selected=files.slice(0,available),errors=[];
    if(files.length>available)errors.push("You can add up to 6 images in total.");
    const addButton=document.getElementById("qrHeroUploadButton");
    if(addButton)addButton.disabled=true;
    try{
        const additions=[];
        for(const file of selected){try{additions.push(await compressQrHeroImage(file));}catch(error){errors.push(error.message||"Could not read "+file.name+".");}}
        if(additions.length){tableQrMenuHeroImages.push(...additions);renderQrHeroImages(true);}
    }finally{
        if(input)input.value="";
        if(addButton)addButton.disabled=tableQrMenuHeroImages.length>=6;
    }
    if(errors.length)alert(errors.join("\n"));
}

async function loadTableQrMenuModule(){
    const grid=document.getElementById("tableQrGrid"),stock=document.getElementById("qrStockGrid");
    if(grid)grid.innerHTML='<div class="table-qr-empty">Loading your POS tables…</div>';
    if(stock)stock.innerHTML='<div class="qr-stock-empty">Loading menu items…</div>';
    try{
        const [tables,items,publication,categories]=await Promise.all([api("/tables"),loadMenuItems(),api("/menu/public-settings"),loadMenuCategoryData()]);
        tableQrMenuTables=Array.isArray(tables)?tables:[];
        tableQrMenuItems=Array.isArray(items)?items:[];
        restaurantMenuPublication=publication;
        qrMenuCategoryNames=(Array.isArray(categories)?categories:[]).filter(category=>category.active!==false).map(category=>String(category.name||"").trim()).filter(Boolean);
        const savedOrder=Array.isArray(publication.categoryOrder)?publication.categoryOrder:[];
        const categoryByKey=new Map(qrMenuCategoryNames.map(name=>[name.toLocaleLowerCase(),name]));
        qrCategoryOrder=[...savedOrder.map(name=>categoryByKey.get(String(name||"").trim().toLocaleLowerCase())).filter(Boolean)];
        qrMenuCategoryNames.forEach(name=>{if(!qrCategoryOrder.some(entry=>entry.toLocaleLowerCase()===name.toLocaleLowerCase()))qrCategoryOrder.push(name);});
        renderQrCategoryOrder();
        const enabled=document.getElementById("publicMenuEnabled"),channel=document.getElementById("publicMenuPriceChannel"),url=document.getElementById("publicMenuUrl"),baseField=document.getElementById("publicMenuBaseUrl"),status=document.getElementById("publicMenuStatus");
        const outletOpen=document.getElementById("publicMenuOutletOpen"),hoursEnabled=document.getElementById("publicMenuHoursEnabled"),openTime=document.getElementById("publicMenuOpenTime"),closeTime=document.getElementById("publicMenuCloseTime");
        tableQrMenuHeroImages=Array.isArray(publication.heroImages)?publication.heroImages.slice(0,6):[];
        renderQrHeroImages();
        if(enabled)enabled.checked=publication.enabled===true;
        if(outletOpen)outletOpen.checked=publication.outletOpen!==false;
        if(hoursEnabled)hoursEnabled.checked=publication.hoursEnabled===true;
        if(openTime)openTime.value=publication.openTime||"09:00";
        if(closeTime)closeTime.value=publication.closeTime||"22:00";
        if(channel){const choices=Array.isArray(publication.qrMenuChannels)?publication.qrMenuChannels:POS_CHANNELS.filter(entry=>entry.qrMenu);channel.innerHTML=choices.map(entry=>`<option value="${esc(entry.key)}">${esc(entry.label)}</option>`).join("");channel.value=choices.some(entry=>entry.key===publication.priceChannel)?publication.priceChannel:choices[0]?.key||"online";}
        const isLoopback=["localhost","127.0.0.1","::1"].includes(window.location.hostname.toLowerCase());
        const suggestedBase=publication.publicBaseUrl||(isLoopback&&publication.localNetworkUrl)||window.location.origin;
        if(baseField)baseField.value=suggestedBase;
        if(url)url.value=parseQrMenuBaseUrl(suggestedBase)+"/restaurant/"+publication.token;
        updateRestaurantMenuLinkPreview();
        if(status)status.textContent=!publication.enabled?"Your QR menu is private until you turn publishing on.":publication.outletOpen===false?"The menu is live, but QR ordering is switched off. Guests can browse and see the closed message.":publication.hoursEnabled?"QR ordering is live during "+(publication.openTime||"09:00")+"–"+(publication.closeTime||"22:00")+" IST.":"Your QR menu is live and accepting orders.";
        renderQrStockItems();
        await renderTableQrCards();
    }catch(error){
        if(grid)grid.innerHTML='<div class="table-qr-empty">Could not load your table QR setup. '+esc(error.message||"Refresh and try again.")+'</div>';
        if(stock)stock.innerHTML='<div class="qr-stock-empty">Could not load menu items.</div>';
        const status=document.getElementById("publicMenuStatus");
        if(status)status.textContent=error.message||"Guest menu settings are unavailable.";
    }
}

function renderQrCategoryOrder(){
    const list=document.getElementById("qrCategoryOrderList");
    if(!list)return;
    if(!qrCategoryOrder.length){list.innerHTML='<li class="qr-category-order-empty">Create menu categories first to arrange them for guests.</li>';return;}
    list.innerHTML=qrCategoryOrder.map((name,index)=>`<li class="qr-category-order-item"><span class="qr-category-order-rank">${index+1}</span><span class="qr-category-order-name">${esc(name)}</span><span class="qr-category-order-actions"><button type="button" class="table-action-btn" aria-label="Move ${esc(name)} up" title="Move up" ${index===0?"disabled":""} onclick="moveQrCategoryOrder(${index},-1)">↑</button><button type="button" class="table-action-btn" aria-label="Move ${esc(name)} down" title="Move down" ${index===qrCategoryOrder.length-1?"disabled":""} onclick="moveQrCategoryOrder(${index},1)">↓</button></span></li>`).join("");
}

function moveQrCategoryOrder(index,direction){
    const target=index+direction;
    if(index<0||target<0||index>=qrCategoryOrder.length||target>=qrCategoryOrder.length)return;
    [qrCategoryOrder[index],qrCategoryOrder[target]]=[qrCategoryOrder[target],qrCategoryOrder[index]];
    renderQrCategoryOrder();
}

async function readQrCategoryOrderFile(file){
    const status=document.getElementById("qrCategoryOrderStatus");
    if(!file)return;
    try{
        const extension=String(file.name||"").split(".").pop().toLowerCase();
        const matrix=extension==="xlsx"?await parseMenuXlsx(file):parseMenuDelimited(await file.text(),extension==="tsv"?"\t":",");
        if(!matrix.length)throw new Error("The file has no category rows.");
        const normalize=value=>String(value||"").trim().toLocaleLowerCase().replace(/[^a-z0-9]/g,"");
        const headers=matrix[0].map(normalize);
        const categoryColumn=headers.findIndex(value=>["category","categories","categoryname"].includes(value));
        const orderColumn=headers.findIndex(value=>["order","displayorder","sortorder","position","sequence"].includes(value));
        if(categoryColumn<0||orderColumn<0)throw new Error("Add Category and Order columns to the first row of your CSV or Excel sheet.");
        const categoryByKey=new Map(qrMenuCategoryNames.map(name=>[name.toLocaleLowerCase(),name]));
        const imported=[];
        const seen=new Set();
        for(const [rowIndex,row] of matrix.slice(1).entries()){
            const rawName=String(row[categoryColumn]||"").trim();
            if(!rawName)continue;
            const name=categoryByKey.get(rawName.toLocaleLowerCase());
            if(!name)throw new Error(`Row ${rowIndex+2}: “${rawName}” is not an active menu category.`);
            const key=name.toLocaleLowerCase();
            if(seen.has(key))throw new Error(`“${name}” appears more than once in the file.`);
            const order=Number(String(row[orderColumn]||"").trim());
            if(!Number.isFinite(order)||order<1)throw new Error(`Row ${rowIndex+2}: enter a display order of 1 or higher.`);
            seen.add(key);
            imported.push({name,order,index:rowIndex});
        }
        if(!imported.length)throw new Error("The file has no category rows to import.");
        imported.sort((a,b)=>a.order-b.order||a.index-b.index);
        qrCategoryOrder=[...imported.map(entry=>entry.name),...qrCategoryOrder.filter(name=>!seen.has(name.toLocaleLowerCase()))];
        renderQrCategoryOrder();
        if(status)status.textContent=`Imported ${imported.length} categories. Save display order to publish the new sequence.`;
        showProfileToast("QR menu category order imported.");
    }catch(error){
        if(status)status.textContent=error.message||"Could not read this category order file.";
    }finally{
        const input=document.getElementById("qrCategoryOrderFile");
        if(input)input.value="";
    }
}

function downloadQrCategoryOrderTemplate(){
    const rows=[["Category","Order"],...qrCategoryOrder.map((name,index)=>[name,index+1])];
    downloadCsvRows(`qr-menu-category-order-${getPOSDateKey()}.csv`,rows);
}

async function saveQrCategoryOrder(){
    const status=document.getElementById("qrCategoryOrderStatus");
    try{
        await api("/menu/public-settings/category-order",{method:"PUT",body:JSON.stringify({categoryOrder:qrCategoryOrder})});
        if(restaurantMenuPublication)restaurantMenuPublication.categoryOrder=qrCategoryOrder.slice();
        if(status)status.textContent="Guest QR menu categories will follow this order.";
        showProfileToast("QR menu category order saved.");
    }catch(error){
        if(status)status.textContent=error.message||"Could not save the QR menu category order.";
    }
}

let qrMenuSettingsSaving=false;
async function saveRestaurantMenuSettings(section="all"){
    if(qrMenuSettingsSaving)return;
    const enabled=document.getElementById("publicMenuEnabled")?.checked===true;
    const outletOpen=document.getElementById("publicMenuOutletOpen")?.checked===true;
    const hoursEnabled=document.getElementById("publicMenuHoursEnabled")?.checked===true;
    const openTime=document.getElementById("publicMenuOpenTime")?.value||"09:00";
    const closeTime=document.getElementById("publicMenuCloseTime")?.value||"22:00";
    const priceChannel=document.getElementById("publicMenuPriceChannel")?.value||"online";
    const status=document.getElementById("publicMenuStatus");
    let publicBaseUrl;
    const availabilityStatus=document.getElementById("qrAvailabilityStatus"),saveButton=section==="availability"?document.querySelector(".qr-availability-save"):null;
    if(section!=="availability"){
        try{publicBaseUrl=parseQrMenuBaseUrl(document.getElementById("publicMenuBaseUrl")?.value||getQrMenuBaseUrl());}
        catch(error){const message=error.message||"Enter a valid QR website address.";if(status)status.textContent=message;if(section==="availability"&&availabilityStatus)availabilityStatus.textContent=message;showProfileToast(message,true);return;}
    }
    qrMenuSettingsSaving=true;
    if(saveButton){saveButton.disabled=true;saveButton.dataset.originalText=saveButton.textContent;saveButton.textContent="Saving…";}
    if(section==="availability"&&availabilityStatus){availabilityStatus.classList.remove("is-error");availabilityStatus.textContent="Saving QR ordering hours…";}
    try{
        const payload={enabled,outletOpen,hoursEnabled,openTime,closeTime,priceChannel,heroImages:tableQrMenuHeroImages};
        if(publicBaseUrl!==undefined)payload.publicBaseUrl=publicBaseUrl;
        const saved=await api("/menu/public-settings",{method:"PUT",body:JSON.stringify(payload)});
        restaurantMenuPublication={...(restaurantMenuPublication||{}),...saved};
        const successMessage=section==="availability"?"QR ordering availability saved successfully.":section==="hero"?"QR menu settings and hero images saved successfully.":section==="address"?"QR menu address saved successfully.":"QR menu settings saved successfully.";
        if(status)status.textContent=successMessage;
        if(availabilityStatus){availabilityStatus.classList.remove("is-error");availabilityStatus.textContent=section==="availability"?successMessage:"";}
        showProfileToast(successMessage,true);
        await loadTableQrMenuModule();
    }catch(error){
        const message=error.message||"Could not save the QR menu settings.";
        if(status)status.textContent=message;
        if(section==="availability"&&availabilityStatus){availabilityStatus.classList.add("is-error");availabilityStatus.textContent=message;}
        showProfileToast(message,true);
    }finally{
        qrMenuSettingsSaving=false;
        if(saveButton){saveButton.disabled=false;saveButton.textContent=saveButton.dataset.originalText||"Save availability";delete saveButton.dataset.originalText;}
    }
}
async function setQrMenuStock(id,inStock){
    try{
        await api("/menu/"+Number(id)+"/qr-stock",{method:"PATCH",body:JSON.stringify({inStock})});
        tableQrMenuItems=await loadMenuItems();
        renderQrStockItems();
        showProfileToast(inStock?"Item marked in stock on the QR menu.":"Item marked sold out on the QR menu.");
    }catch(error){
        alert(error.message||"Could not update the QR menu stock status.");
        try{tableQrMenuItems=await loadMenuItems();renderQrStockItems();}catch(_){}
    }
}

function qrMenuTableUrl(table){
    const url=new URL(getQrMenuBaseUrl()+"/restaurant/"+restaurantMenuPublication.token);
    url.searchParams.set("table",String(table.table_number||""));
    return url.toString();
}

async function renderTableQrCards(){
    const grid=document.getElementById("tableQrGrid");
    if(!grid)return;
    const select=document.getElementById("tableQrTableSelect");
    const previousValue=select?.value||"";
    tableQrMenuQrData=new Map();
    tableQrMenuPosterData=new Map();
    if(!tableQrMenuTables.length){
        grid.innerHTML='<div class="table-qr-empty">No POS tables yet. Add tables in <button type="button" class="table-action-btn" onclick="showPage(\'tables\')">Tables</button> to create their QR codes.</div>';
        return;
    }
    if(select){
        const options=tableQrMenuTables.map(table=>'<option value="'+Number(table.id)+'">'+esc(qrTableDisplayName(table.table_number))+'</option>').join("");
        select.innerHTML='<option value="">Choose a table…</option>'+options;
        select.value=tableQrMenuTables.some(table=>String(table.id)===previousValue)?previousValue:"";
    }
    const selectedTable=tableQrMenuTables.find(table=>Number(table.id)===Number(select?.value));
    if(!selectedTable){
        grid.innerHTML='<div class="table-qr-empty"><strong>Choose a table to get started</strong><span>Only the selected table QR will be generated. Download it as a PNG or print a table card.</span></div>';
        return;
    }
    grid.innerHTML=[selectedTable].map(table=>{
        const id=Number(table.id),label=qrTableDisplayName(table.table_number),targetUrl=qrMenuTableUrl(table);
        return '<article class="table-qr-card"><div class="table-qr-card-head"><h4>'+esc(label)+'</h4><span>'+esc(table.status||"Available")+'</span></div>'
            +'<div class="table-qr-preview"><img id="tableQrImage'+id+'" alt="QR code for '+esc(label)+'" hidden><div id="tableQrPlaceholder'+id+'" class="table-qr-placeholder">Generating QR…</div></div>'
            +'<span class="table-qr-link" title="'+esc(targetUrl)+'">'+esc(targetUrl)+'</span>'
            +'<div class="table-qr-actions"><button id="tableQrDownload'+id+'" type="button" class="table-action-btn" onclick="downloadTableMenuQr('+id+')" disabled>↓ Download PNG</button><button id="tableQrPrint'+id+'" type="button" class="big-btn" onclick="printTableMenuQr('+id+')" disabled>Print</button></div></article>';
    }).join("");
    await generateTableMenuQr(selectedTable);
}

async function generateTableMenuQr(table){
    const id=Number(table.id),image=document.getElementById("tableQrImage"+id),placeholder=document.getElementById("tableQrPlaceholder"+id);
    const download=document.getElementById("tableQrDownload"+id),print=document.getElementById("tableQrPrint"+id);
    try{
        const result=await api("/menu/public-settings/qr",{method:"POST",body:JSON.stringify({url:qrMenuTableUrl(table)})});
        if(!result.dataUrl)throw new Error("QR image was not returned.");
        tableQrMenuQrData.set(String(id),result.dataUrl);
        const posterDataUrl=await createGenzTableQrPoster(table,result.dataUrl);
        tableQrMenuPosterData.set(String(id),posterDataUrl);
        image.src=posterDataUrl;image.hidden=false;
        if(placeholder)placeholder.hidden=true;
        if(download)download.disabled=false;
        if(print)print.disabled=false;
    }catch(error){if(placeholder)placeholder.textContent=error.message||"Could not generate this QR code.";}
}

function downloadTableMenuQr(tableId){
    const table=tableQrMenuTables.find(row=>Number(row.id)===Number(tableId)),dataUrl=tableQrMenuPosterData.get(String(tableId));
    if(!table||!dataUrl)return;
    const safeName=qrTableDisplayName(table.table_number||table.id).replace(/[^a-z0-9_-]+/gi,"-");
    const link=document.createElement("a");link.href=dataUrl;link.download="table-"+safeName+"-menu-qr.png";document.body.appendChild(link);link.click();link.remove();
}

function printTableMenuQr(tableId){
    const table=tableQrMenuTables.find(row=>Number(row.id)===Number(tableId)),dataUrl=tableQrMenuPosterData.get(String(tableId));
    if(!table||!dataUrl)return;
    const tableLabel=qrTableDisplayName(table.table_number);
    const printWindow=window.open("","_blank","width=760,height=900");
    if(!printWindow){alert("Allow pop-ups for this POS page to print a table QR.");return;}
    printWindow.document.write('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+esc(tableLabel)+' menu QR</title><style>@page{size:A4;margin:10mm}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#eee9f8;font-family:Arial,sans-serif}.sheet{display:grid;place-items:center;width:100%;min-height:275mm}.sheet img{display:block;width:min(170mm,100%);height:auto;max-height:275mm;object-fit:contain}.print-action{position:fixed;top:16px;right:16px;padding:11px 18px;border:0;border-radius:999px;background:#d9fb55;color:#25222f;font-weight:900;cursor:pointer}@media print{body{min-height:auto;background:#fff}.sheet{min-height:0}.sheet img{width:170mm;max-height:275mm}.print-action{display:none}}</style></head><body><main class="sheet"><img src="'+dataUrl+'" alt="'+esc(tableLabel)+' themed menu QR"></main><button class="print-action" onclick="window.print()">Print QR ✦</button><script>window.addEventListener("load",()=>setTimeout(()=>window.print(),300));</script></body></html>');
    printWindow.document.close();
}

function renderQrStockItems(){
    const grid=document.getElementById("qrStockGrid");
    if(!grid)return;
    const term=String(document.getElementById("qrStockSearch")?.value||"").trim().toLowerCase();
    const items=tableQrMenuItems.filter(item=>!term||String(item.name||"").toLowerCase().includes(term)||String(item.category||"").toLowerCase().includes(term));
    if(!items.length){
        grid.innerHTML=tableQrMenuItems.length?'<div class="qr-stock-empty">No menu items match that search.</div>':'<div class="qr-stock-empty">No menu items yet. Add them in the Menu module first.</div>';
        return;
    }
    grid.innerHTML=items.map(item=>{
        const inStock=item.qr_available!==false;
        return '<article class="qr-stock-card"><div><strong>'+esc(item.name)+'</strong><small>'+esc(item.category||"Menu item")+' · '+(item.available===false?"POS off":"POS on")+'</small></div><label class="menu-availability-toggle"><input type="checkbox" '+(inStock?"checked":"")+' onchange="setQrMenuStock('+Number(item.id)+',this.checked)" aria-label="Mark '+esc(item.name)+' as in stock for QR"><span>'+(inStock?"In Stock":"Sold Out")+'</span></label></article>';
    }).join("");
}

async function printOrderKOT(orderId){
    await printKOT(orderId);
}
let posQrServiceRequestCursor=null;
let posQrServiceRequestTimer=null;
let posQrServiceRequestBusy=false;
let posQrServiceRequestGeneration=0;
let qrServiceSpeechQueue=[];
let qrServiceSpeechActive=false;
let qrServiceSpeechGeneration=0;
let qrServiceSpeechRetryArmed=false;
let qrServiceSpeechRetryHandler=null;
let qrServiceVoiceOperational=true;
function setQrServiceVoiceOperational(operational){
    const next=operational!==false;
    if(qrServiceVoiceOperational===next)return;
    qrServiceVoiceOperational=next;
    if(next)return;
    qrServiceSpeechQueue=[];
    pendingQrServiceVoiceRequests=[];
    qrServiceSpeechGeneration++;
    qrServiceSpeechActive=false;
    if(qrServiceSpeechRetryHandler){document.removeEventListener("pointerdown",qrServiceSpeechRetryHandler,true);document.removeEventListener("keydown",qrServiceSpeechRetryHandler,true);qrServiceSpeechRetryHandler=null;}
    qrServiceSpeechRetryArmed=false;
    try{window.speechSynthesis?.cancel();}catch(_){}
    window.cafePOSDesktop?.cancelHindiAlert?.();
}
function warmQrTableServiceSpeech(){
    if(!window.speechSynthesis)return;
    try{window.speechSynthesis.getVoices();}catch(error){console.warn("Could not initialize Hindi table-service speech:",error.message);}
}
function flushPendingQrServiceVoices(){
    if(!qrServiceVoiceOperational){pendingQrServiceVoiceRequests=[];return;}
    if(!pendingQrServiceVoiceRequests.length)return;
    const pending=pendingQrServiceVoiceRequests.splice(0);
    pending.forEach(queueQrTableServiceVoice);
}
function armQrServiceSpeechRetry(){
    if(qrServiceSpeechRetryArmed)return;
    qrServiceSpeechRetryArmed=true;
    const retry=()=>{
        document.removeEventListener("pointerdown",retry,true);
        document.removeEventListener("keydown",retry,true);
        qrServiceSpeechRetryArmed=false;
        qrServiceSpeechRetryHandler=null;
        if(!currentUser)return;
        primeKOTAlertAudio();
        flushPendingQrServiceVoices();
    };
    qrServiceSpeechRetryHandler=retry;
    document.addEventListener("pointerdown",retry,{once:true,capture:true});
    document.addEventListener("keydown",retry,{once:true,capture:true});
}
function showQrTableServiceRequestToast(request){
    let stack=document.getElementById("qrServiceRequestToastStack");
    if(!stack){stack=document.createElement("div");stack.id="qrServiceRequestToastStack";stack.className="qr-service-request-toast-stack";stack.setAttribute("aria-live","polite");stack.setAttribute("aria-relevant","additions");document.body.appendChild(stack);}
    const clean=String(request.request_type||"")==="clean_table",table=String(request.table_number||"").trim()||"—";
    const toast=document.createElement("article");toast.className="qr-service-request-toast";toast.setAttribute("role","status");
    const icon=document.createElement("span");icon.className="qr-service-request-icon";icon.setAttribute("aria-hidden","true");icon.textContent=clean?"✧":"♧";
    const copy=document.createElement("span");copy.className="qr-service-request-copy";
    const title=document.createElement("strong");title.textContent=clean?`टेबल नंबर ${table} · सफ़ाई का अनुरोध`:`टेबल नंबर ${table} · वेटर का अनुरोध`;
    const detail=document.createElement("small");detail.textContent=clean?"कृपया इस टेबल को साफ़ करें।":"कृपया इस टेबल पर वेटर भेजें।";
    copy.append(title,detail);
    const close=document.createElement("button");close.className="qr-service-request-close";close.type="button";close.setAttribute("aria-label","Dismiss table request notification");close.textContent="×";
    close.addEventListener("click",()=>toast.remove());toast.append(icon,copy,close);stack.appendChild(toast);
    requestAnimationFrame(()=>toast.classList.add("show"));
    toast._hideTimer=setTimeout(()=>{toast.classList.remove("show");setTimeout(()=>toast.remove(),220);},18000);
}
function queueQrTableServiceVoice(request){
    if(!qrServiceVoiceOperational)return;
    if(!window.speechSynthesis&&!window.cafePOSDesktop?.speakHindiAlert)return;
    const table=String(request.table_number||"").trim()||"—";
    const clean=String(request.request_type||"")==="clean_table";
    const text=clean
        ?`टेबल नंबर ${table} को साफ़ कर दीजिए।`
        :`टेबल नंबर ${table} पर वेटर को बुलाया जा रहा है।`;
    qrServiceSpeechQueue.push({text,request,generation:qrServiceSpeechGeneration});
    if(qrServiceSpeechActive)return;
    const findHindiVoice=()=>{
        const voices=window.speechSynthesis?.getVoices?.()||[];
        const hindiVoices=voices.filter(voice=>/^hi(?:[-_]|$)/i.test(String(voice.lang||"")));
        const maleVoiceName=/(?:^|[\s_-])male(?:$|[\s_-])|hemant|rishi|madhur|amit|arjun|neeraj|rahul|aditya|rohit|vivek/i;
        const naturalVoiceName=/natural|neural|premium|enhanced|google/i;
        const namedMaleVoices=hindiVoices.filter(voice=>maleVoiceName.test(voice.name||""));
        const candidates=namedMaleVoices.length?namedMaleVoices:hindiVoices;
        const voiceScore=voice=>(

            (/^hi[-_]IN$/i.test(String(voice.lang||""))?50:0)
            +(naturalVoiceName.test(`${voice.name||""} ${voice.voiceURI||""}`)?25:0)
            +(voice.localService===false?5:0)
            +(voice.default?1:0)
        );
        return candidates.slice().sort((left,right)=>voiceScore(right)-voiceScore(left))[0]||null;
    };
    const waitForHindiVoice=()=>new Promise(resolve=>{
        const existing=findHindiVoice();
        if(existing){resolve(existing);return;}
        let settled=false;
        const finish=voice=>{if(settled)return;settled=true;clearTimeout(timer);window.speechSynthesis?.removeEventListener?.("voiceschanged",onVoicesChanged);resolve(voice||null);};
        const onVoicesChanged=()=>{const voice=findHindiVoice();if(voice)finish(voice);};
        const timer=setTimeout(()=>finish(findHindiVoice()),window.cafePOSDesktop?350:5000);
        window.speechSynthesis?.addEventListener?.("voiceschanged",onVoicesChanged);
    });
    const speakNext=async()=>{
        const next=qrServiceSpeechQueue.shift();
        if(!next){qrServiceSpeechActive=false;return;}
        qrServiceSpeechActive=true;
        const generation=next.generation;
        const voice=await waitForHindiVoice();
        if(generation!==qrServiceSpeechGeneration){qrServiceSpeechActive=false;return;}
        if(!voice&&window.cafePOSDesktop?.speakHindiAlert){
            try{
                const result=await window.cafePOSDesktop.speakHindiAlert(next.text);
                if(generation!==qrServiceSpeechGeneration){qrServiceSpeechActive=false;return;}
                if(result?.success){qrServiceSpeechActive=false;setTimeout(speakNext,180);return;}
                if(result?.error)console.warn("Windows Hindi table-service voice fallback failed:",result.error);
            }catch(error){console.warn("Windows Hindi table-service voice fallback failed:",error.message);}
        }
        if(!voice){
            // Do not let an English default voice read Hindi text as English.
            if(!window.cafePOSDesktop){pendingQrServiceVoiceRequests.push(next.request);armQrServiceSpeechRetry();}
            qrServiceSpeechActive=false;
            setTimeout(speakNext,180);
            return;
        }
        const utterance=new SpeechSynthesisUtterance(next.text);
        utterance.lang=voice.lang||"hi-IN";utterance.rate=0.94;utterance.pitch=1;utterance.volume=1;utterance.voice=voice;
        let finished=false;
        const finishSpeech=event=>{
            if(finished)return;finished=true;clearTimeout(watchdog);
            if(event?.error&&generation===qrServiceSpeechGeneration){pendingQrServiceVoiceRequests.push(next.request);armQrServiceSpeechRetry();}
            setTimeout(speakNext,180);
        };
        utterance.onend=finishSpeech;
        utterance.onerror=event=>{if(window.cafePOSDesktop)console.warn("Desktop Hindi table-service speech failed:",event?.error||"unknown error");finishSpeech(event);};
        const watchdog=setTimeout(()=>finishSpeech({error:"timeout"}),20000);
        try{window.speechSynthesis.resume();window.speechSynthesis.speak(utterance);}catch(_){finishSpeech({error:"not-allowed"});}
    };
    speakNext();
}

async function pollQrTableServiceAlerts(force=false,suppliedResult=undefined){
    if(!currentUser){stopQrTableServiceAlerts();return;}
    if((document.visibilityState!=="visible"&&!window.cafePOSDesktop)||posQrServiceRequestBusy||(notificationSocketConnected&&!force))return;
    const generation=posQrServiceRequestGeneration,businessId=String(currentUser.business_id||"");
    posQrServiceRequestBusy=true;
    try{
        const query=posQrServiceRequestCursor===null?"":"?afterId="+encodeURIComponent(String(posQrServiceRequestCursor));
        const result=suppliedResult===undefined?await apiWithTimeout("/qr-service-requests"+query,12000):suppliedResult;
        if(!result)return;
        if(generation!==posQrServiceRequestGeneration||businessId!==String(currentUser?.business_id||""))return;
        setQrServiceVoiceOperational(result.orderingOpen!==false);
        const latestId=Math.max(0,Number(result.latestId)||0);
        if(posQrServiceRequestCursor===null){
            posQrServiceRequestCursor=latestId;
            saveNotificationCursor("service",posQrServiceRequestCursor);
            return;
        }
        if(posQrServiceRequestCursor>latestId){
            posQrServiceRequestCursor=latestId;
        }
        const requests=Array.isArray(result.requests)?result.requests:[];
        if(requests.length){
            const voiceRequests=[];
            let buzzerCount=0;
            for(const request of requests){
                const clean=String(request.request_type||"")==="clean_table";
                const notificationEnabled=appSettings[clean?"qrCleanTableNotification":"qrCallWaiterNotification"]!==false;
                const voiceAndBuzzerEnabled=appSettings[clean?"qrCleanTableSound":"qrCallWaiterSound"]!==false;
                const buzzerOnlyEnabled=appSettings[clean?"qrCleanTableBuzzer":"qrCallWaiterBuzzer"]===true;
                if(notificationEnabled)showQrTableServiceRequestToast(request);
                const soundEnabled=voiceAndBuzzerEnabled||buzzerOnlyEnabled;
                let nativeHandled=false;
                if(window.cafePOSDesktop?.notifyTableServiceAlert&&(notificationEnabled||soundEnabled)){
                    try{
                        const nativeResult=await window.cafePOSDesktop.notifyTableServiceAlert({
                            requestType:clean?"clean_table":"call_waiter",
                            tableNumber:request.table_number,
                            notification:notificationEnabled,
                            sound:soundEnabled,
                            voice:voiceAndBuzzerEnabled&&qrServiceVoiceOperational
                        });
                        nativeHandled=nativeResult?.handled===true;
                    }catch(error){console.warn("Windows table-service notification failed:",error.message);}
                }
                if(voiceAndBuzzerEnabled&&qrServiceVoiceOperational&&!nativeHandled)voiceRequests.push(request);
                if(soundEnabled&&!nativeHandled)buzzerCount++;
            }
            voiceRequests.forEach(queueQrTableServiceVoice);
            if(buzzerCount){
                const audio=ensureKOTAlertAudio();
                if(audio?.state==="running"){
                    for(let i=0;i<Math.min(3,buzzerCount);i++)emitPOSNotificationBuzzer();
                }else{
                    pendingQrServiceAlertSounds=Math.min(3,pendingQrServiceAlertSounds+buzzerCount);
                }
            }
        }

        posQrServiceRequestCursor=Math.max(posQrServiceRequestCursor,Number(result.cursorId||result.latestId||0));
        saveNotificationCursor("service",posQrServiceRequestCursor);
    }catch(error){if(generation===posQrServiceRequestGeneration)console.warn("QR table service notification check failed:",error.message);}
    finally{if(generation===posQrServiceRequestGeneration)posQrServiceRequestBusy=false;}
}
function startQrTableServiceAlerts(){
    stopQrTableServiceAlerts();
    if(!currentUser)return;
    warmQrTableServiceSpeech();
    // Treat login/reload as a fresh session: establish a baseline and don't replay
    // table-service requests that were already present before the POS reopened.
    posQrServiceRequestCursor=loadNotificationCursor("service");
    document.addEventListener("pointerdown",primeKOTAlertAudio,{once:true,capture:true});
    document.addEventListener("keydown",primeKOTAlertAudio,{once:true,capture:true});
    ensureRealtimeNotificationStream();
}
function stopQrTableServiceAlerts(){
    posQrServiceRequestGeneration++;
    if(posQrServiceRequestTimer){clearInterval(posQrServiceRequestTimer);posQrServiceRequestTimer=null;}
    if(qrServiceSpeechRetryHandler){document.removeEventListener("pointerdown",qrServiceSpeechRetryHandler,true);document.removeEventListener("keydown",qrServiceSpeechRetryHandler,true);qrServiceSpeechRetryHandler=null;qrServiceSpeechRetryArmed=false;}
    posQrServiceRequestCursor=null;posQrServiceRequestBusy=false;qrServiceSpeechQueue=[];qrServiceSpeechActive=false;qrServiceSpeechGeneration++;pendingQrServiceAlertSounds=0;pendingQrServiceVoiceRequests=[];
    document.getElementById("qrServiceRequestToastStack")?.remove();
    try{if(window.speechSynthesis)window.speechSynthesis.cancel();}catch(_){}
    window.cafePOSDesktop?.cancelHindiAlert?.();
}
let posQrOrderAlertCursor=null;
let posQrOrderActivityCursor=null;
let posOrderNotificationCursor=null;
let posQrOrderAlertTimer=null;
let posQrOrderAlertBusy=false;
let lastQrOrderFallbackRefreshAt=0;
function playPOSQrOrderAlertSound(){
    const context=ensureKOTAlertAudio();
    if(!context||context.state!=="running"){
        pendingQrAlertSounds=Math.min(3,pendingQrAlertSounds+1);
        return;
    }
    emitPOSQrOrderAlertSound();
}
const recentQrKitchenAlertAt=new Map();
function playQrKitchenAlertOnce(orderId){
    const id=Number(orderId||0);
    if(!id)return false;
    const now=Date.now();
    const previous=Number(recentQrKitchenAlertAt.get(id)||0);
    if(now-previous<4500)return false;
    recentQrKitchenAlertAt.set(id,now);
    for(const [key,createdAt] of recentQrKitchenAlertAt){
        if(now-Number(createdAt||0)>30000)recentQrKitchenAlertAt.delete(key);
    }
    if(recentQrKitchenAlertAt.size>200)recentQrKitchenAlertAt.delete(recentQrKitchenAlertAt.keys().next().value);
    playKOTAlertSound();
    return true;
}
function emitPOSQrOrderAlertSound(){
    emitPOSNotificationBuzzer();
}
function showQROrderArrivalToast(arrivals,accepted=false,itemsAdded=false){
    const items=Array.isArray(arrivals)?arrivals:[];
    if(!items.length)return;
    let toast=document.getElementById("qrOrderArrivalToast");
    if(!toast){
        toast=document.createElement("div");
        toast.id="qrOrderArrivalToast";
        toast.className="qr-order-arrival-toast";
        toast.setAttribute("role","status");
        toast.setAttribute("aria-live","polite");
        document.body.appendChild(toast);
    }
    const first=items[0];
    const table=first.table_number?` · Table ${first.table_number}`:"";
    const orderText=items.length===1?`${first.order_number||"QR order"}${table}`:itemsAdded?`${items.length} QR orders received new items`:accepted?`${items.length} QR orders are ready for the kitchen`:`${items.length} new QR orders have arrived`;
    const canViewOrders=hasPermission("orders","view");
    const title=itemsAdded?(items.length===1?"New items added to QR order":"New items added to QR orders"):accepted?(items.length===1?"QR order accepted":"QR orders accepted"):(items.length===1?"New QR order received":"New QR orders received");
    toast.innerHTML=`<span class="qr-order-arrival-icon" aria-hidden="true">▦</span><span class="qr-order-arrival-copy"><strong>${title}</strong><span>${esc(orderText)}</span></span><button type="button" class="qr-order-arrival-view">${canViewOrders?"View orders":"Open kitchen"}</button><button type="button" class="qr-order-arrival-close" aria-label="Dismiss notification">×</button>`;
    toast.querySelector(".qr-order-arrival-view")?.addEventListener("click",()=>{if(canViewOrders){showPage("orders");updateOrdersTable(true,false);}else{showPage("kitchen");loadKOT(false);}toast.classList.remove("show");});
    toast.querySelector(".qr-order-arrival-close")?.addEventListener("click",()=>toast.classList.remove("show"));
    toast.classList.add("show");
    clearTimeout(toast._hideTimer);
    toast._hideTimer=setTimeout(()=>toast.classList.remove("show"),12000);
}
function showPOSOrderArrivalToast(arrivals){
    const items=Array.isArray(arrivals)?arrivals:[];
    if(!items.length||appSettings.enableNotifications===false)return;
    let toast=document.getElementById("posOrderArrivalToast");
    if(!toast){toast=document.createElement("div");toast.id="posOrderArrivalToast";toast.className="qr-order-arrival-toast";toast.setAttribute("role","status");toast.setAttribute("aria-live","polite");document.body.appendChild(toast);}
    const first=items[0];
    const table=first.table_number?" · Table "+first.table_number:"";
    const detail=items.length===1?(first.order_number||"POS order")+table:items.length+" new POS orders have arrived";
    const canViewOrders=hasPermission("orders","view");
    const title=items.length===1?"New POS order received":"New POS orders received";
    toast.innerHTML='<span class="qr-order-arrival-icon" aria-hidden="true">▦</span><span class="qr-order-arrival-copy"><strong>'+title+'</strong><span>'+esc(detail)+'</span></span><button type="button" class="qr-order-arrival-view">'+(canViewOrders?"View orders":"Open kitchen")+'</button><button type="button" class="qr-order-arrival-close" aria-label="Dismiss notification">×</button>';
    toast.querySelector(".qr-order-arrival-view")?.addEventListener("click",()=>{if(canViewOrders){showPage("orders");updateOrdersTable(true,false);}else{showPage("kitchen");loadKOT(false);}toast.classList.remove("show");});
    toast.querySelector(".qr-order-arrival-close")?.addEventListener("click",()=>toast.classList.remove("show"));
    toast.classList.add("show");clearTimeout(toast._hideTimer);toast._hideTimer=setTimeout(()=>toast.classList.remove("show"),12000);
}
function handlePOSOrderNotifications(result){
    if(!result||!currentUser)return;
    if(posOrderNotificationCursor===null)posOrderNotificationCursor=loadNotificationCursor("pos-orders");
    const latestOrderId=Math.max(0,Number(result.latestOrderId)||0);
    const responseCursor=Math.max(0,Number(result.cursorOrderId??latestOrderId)||0);
    const orders=Array.isArray(result.orders)?result.orders:[];
    const firstRun=posOrderNotificationCursor===null;
    const backendCursorReset=!firstRun&&latestOrderId<posOrderNotificationCursor;
    const newOrders=(firstRun||backendCursorReset)?[]:orders.filter(order=>Number(order.id)>posOrderNotificationCursor);
    posOrderNotificationCursor=(firstRun||backendCursorReset)?responseCursor:Math.max(posOrderNotificationCursor,responseCursor);
    saveNotificationCursor("pos-orders",posOrderNotificationCursor);
    if(newOrders.length&&appSettings.enableNotifications!==false){
        playPOSQrOrderAlertSound();showPOSOrderArrivalToast(newOrders);
        newOrders.forEach(order=>notifyDesktopIncomingOrder(order,"pos-order:"+Number(order.id)));
        if(hasPermission("orders","view")&&document.getElementById("orders")?.classList.contains("active-page"))updateOrdersTable(true,false);
    }
    if(result.hasMore)runNotificationCatchup(true,["orders"]);
}
async function pollPOSQrOrderAlerts(force=false,suppliedResult=undefined){
    if(!currentUser){stopPOSQrOrderAlerts();return;}
    if(document.visibilityState!=="visible"&&!window.cafePOSDesktop)return;
    if((!hasPermission("orders","view")&&!hasPermission("kitchen","view"))||posQrOrderAlertBusy||(notificationSocketConnected&&!force))return;
    posQrOrderAlertBusy=true;
    try{
        const cursors=new URLSearchParams();
        if(posQrOrderAlertCursor!==null)cursors.set("afterId",String(posQrOrderAlertCursor));
        if(posQrOrderActivityCursor!==null)cursors.set("afterActivityId",String(posQrOrderActivityCursor));
        const query=cursors.toString(),url="/orders/qr-notifications"+(query?"?"+query:"");
        const result=suppliedResult===undefined?await apiWithTimeout(url,12000,{cache:"no-store"}):suppliedResult;
        if(!result)return;
        const latest=Number(result.latestOrderId||0);
        const latestActivity=Number(result.latestActivityId||0);
        const arrivals=Array.isArray(result.orders)?result.orders:[];
        const updates=Array.isArray(result.updates)?result.updates:[];
        const acceptedOrders=Array.isArray(result.acceptedOrders)?result.acceptedOrders:[];
        const statusChanges=Array.isArray(result.statusChanges)?result.statusChanges:[];
        posQrOrderAlertCursor=Math.max(posQrOrderAlertCursor,Number(result.cursorOrderId??latest));
        posQrOrderActivityCursor=Math.max(posQrOrderActivityCursor,Number(result.cursorActivityId??latestActivity));
        saveNotificationCursor("qr-orders",posQrOrderAlertCursor);saveNotificationCursor("qr-orders-activity",posQrOrderActivityCursor);
        const acceptedIds=new Set(acceptedOrders.map(order=>Number(order.id)));
        const unacceptedArrivals=arrivals.filter(order=>!acceptedIds.has(Number(order.id)));
        if(unacceptedArrivals.length){
            // QR orders are a separate arrival source from regular POS KOTs. Alert
            // kitchen users here instead of relying on the KOT poll's initial seed.
            if(canKitchenReceiveKOTAlerts())unacceptedArrivals.forEach(order=>playQrKitchenAlertOnce(order.id));
            else playPOSQrOrderAlertSound();
            unacceptedArrivals.forEach(order=>notifyDesktopIncomingOrder(order,`order:${Number(order.id)}`));
            showQROrderArrivalToast(unacceptedArrivals);
        }
        if(acceptedOrders.length){
            if(canKitchenReceiveKOTAlerts())acceptedOrders.forEach(order=>playQrKitchenAlertOnce(order.id));
            else playPOSQrOrderAlertSound();
            acceptedOrders.forEach(order=>notifyDesktopIncomingOrder(order,`order:${Number(order.id)}`));
            showQROrderArrivalToast(acceptedOrders,true);
        }
        if(updates.length){
            if(canKitchenReceiveKOTAlerts())updates.forEach(order=>playQrKitchenAlertOnce(order.id));
            else playPOSQrOrderAlertSound();
            updates.forEach(order=>notifyDesktopIncomingOrder(order,`update:${Number(order.id)}:${Number(order.activity_id)}`,"qr-items-added"));
            showQROrderArrivalToast(updates,false,true);
        }
        if((arrivals.length||updates.length||acceptedOrders.length||statusChanges.length)&&hasPermission("orders","view")&&document.getElementById("orders")?.classList.contains("active-page"))await updateOrdersTable(true,false);
        const changedSelectedOrder=updates.some(order=>Number(order.id)===Number(window.selectedOrderId))||acceptedOrders.some(order=>Number(order.id)===Number(window.selectedOrderId))||statusChanges.some(order=>Number(order.id)===Number(window.selectedOrderId));
        if(changedSelectedOrder)await viewOrder(Number(window.selectedOrderId));
    }catch(error){
        console.warn("QR order notification check failed:",error.message);
        if(hasPermission("orders","view")&&document.getElementById("orders")?.classList.contains("active-page")&&Date.now()-lastQrOrderFallbackRefreshAt>=30000){
            lastQrOrderFallbackRefreshAt=Date.now();
            await updateOrdersTable(true,false);
        }
    }
    finally{posQrOrderAlertBusy=false;}
}
function startPOSQrOrderAlerts(){
    if(posQrOrderAlertTimer){clearInterval(posQrOrderAlertTimer);posQrOrderAlertTimer=null;}
    posQrOrderAlertCursor=loadNotificationCursor("qr-orders");
    posQrOrderActivityCursor=loadNotificationCursor("qr-orders-activity");
    posOrderNotificationCursor=loadNotificationCursor("pos-orders");
    if(!currentUser||(!hasPermission("orders","view")&&!hasPermission("kitchen","view")))return;
    if(!window.__qrKitchenAlertAudioUnlockListener){
        // Chromium can suspend an audio context after a tab sleeps. Keep this
        // gesture hook active so the next staff interaction resumes the buzzer.
        document.addEventListener("pointerdown",primeKOTAlertAudio,{capture:true});
        document.addEventListener("keydown",primeKOTAlertAudio,{capture:true});
        window.__qrKitchenAlertAudioUnlockListener=true;
    }
    ensureRealtimeNotificationStream();
}
function stopPOSQrOrderAlerts(){
    if(posQrOrderAlertTimer){clearInterval(posQrOrderAlertTimer);posQrOrderAlertTimer=null;}
    posQrOrderAlertCursor=null;
    posOrderNotificationCursor=null;
}
if(!window.__qrOrderRefreshTimer){
    window.__qrOrderRefreshTimer=setInterval(()=>{
        if(document.visibilityState!=="visible"||!currentUser)return;
        if(hasPermission("orders","view")&&document.getElementById("orders")?.classList.contains("active-page"))updateOrdersTable(true,Date.now()-lastOrderDetailsRefreshAt>=60000);
        else if(hasPermission("tables","view")&&document.getElementById("table-view")?.classList.contains("active-page"))loadTables();
    },60000);
}
