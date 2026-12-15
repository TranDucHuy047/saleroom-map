(() => {
  "use strict";

  const LOCAL_BRIDGE_BASE = "http://127.0.0.1:18766";
  const PIN_STORAGE_KEY = "salemap_saved_pin_v1";
  const WORKSPACE_STORAGE_KEY = "salemap_workspace_id_v1";
  const LAST_CLOUD_WORKSPACE_KEY = "salemap_last_cloud_wid_v1";
  const MOBILE_EDITS_KEY = "salemap_mobile_edits_v1";
  const INSTALL_DISMISS_KEY = "salemap_install_dismissed";
  const CHAT_API_STORAGE_KEY = "salemap_chat_api_url_v1";
  const VAULT_DB_NAME = "salemap_vault_v1";
  const VAULT_STORE = "kv";
  const _vaultMemFallback = new Map();

  function safeStorageGet(store, key) {
    try {
      return store.getItem(key) || "";
    } catch (_e) {
      return "";
    }
  }

  function safeStorageSet(store, key, val) {
    try {
      if (val === null || val === undefined || val === "") store.removeItem(key);
      else store.setItem(key, String(val));
    } catch (_e) {}
  }

  function _readParamBoth(name) {
    try {
      const q = new URLSearchParams(window.location.search).get(name);
      if (q && q.trim()) return q.trim();
      const hRaw = String(window.location.hash || "").replace(/^#/, "");
      const h = new URLSearchParams(hRaw).get(name);
      if (h && h.trim()) return h.trim();
    } catch (_e) {}
    return "";
  }

  function resolveInitialPin() {
    const paramPin = _readParamBoth("pin");
    if (paramPin) return paramPin;
    return safeStorageGet(localStorage, PIN_STORAGE_KEY) || safeStorageGet(sessionStorage, "sale_map_pin") || "";
  }

  function resolveInitialWorkspaceState() {
    const urlKho = _readParamBoth("kho").toLowerCase();
    const urlSync = _readParamBoth("sync");
    const urlChatApi = _readParamBoth("chat_api").replace(/\/+$/, "");
    if (urlKho) {
      safeStorageSet(localStorage, WORKSPACE_STORAGE_KEY, urlKho);
      safeStorageSet(localStorage, LAST_CLOUD_WORKSPACE_KEY, urlKho);
    }
    if (urlChatApi) {
      safeStorageSet(localStorage, CHAT_API_STORAGE_KEY, urlChatApi);
    }
    if (urlKho || urlSync) {
      try {
        const u = new URL(window.location.href);
        if (urlSync) {
          u.searchParams.delete("sync");
          window.history.replaceState({}, "", u.toString());
        }
      } catch (_e) {}
    }
    return {
      workspaceId: urlKho || safeStorageGet(localStorage, WORKSPACE_STORAGE_KEY).toLowerCase(),
      preferCloudWorkspace: Boolean(urlKho),
      pendingSyncUrl: urlSync,
      chatApiOverride: urlChatApi || safeStorageGet(localStorage, CHAT_API_STORAGE_KEY).replace(/\/+$/, "")
    };
  }

  const IS_CLOUD_HOST = /\.(github\.io|pages\.dev|netlify\.app|vercel\.app)$/i.test(window.location.hostname || "");
  const _initWs = resolveInitialWorkspaceState();

  const STATE = {
    rooms: [],
    filteredRooms: [],
    districts: [],
    selectedCode: null,
    onlyAvailable: true,
    lockedOnly: false,
    districtFilter: "",
    priceFilter: "",
    tagFilter: "",
    searchText: "",
    sortByNearest: false,
    userLoc: null,
    pin: resolveInitialPin(),
    pinAttempted: false,
    workspaceId: _initWs.workspaceId,
    preferCloudWorkspace: _initWs.preferCloudWorkspace,
    pendingSyncUrl: _initWs.pendingSyncUrl,
    isStandalone: Boolean(window.__STANDALONE_DATA__),
    isCloudMode: Boolean(window.__CLOUD_MODE__) || IS_CLOUD_HOST,
    isFileProtocol: window.location.protocol === "file:",
    usingSnapshot: false,
    apiBase: window.location.protocol === "file:" ? LOCAL_BRIDGE_BASE : "",
    isSatellite: false,
    editingPinCode: null,
    lightboxPhotos: [],
    lightboxIndex: 0,
    chatApiUrl: _initWs.chatApiOverride || String(window.__CHAT_API_URL__ || "").trim().replace(/\/+$/, ""),
    aiFilteredCodes: null,
    aiHistory: [],
    aiSending: false,
    aiLastMatchedCount: 0
  };

  let deferredInstallPrompt = null;

  let map = null;
  let streetLayer = null;
  let satelliteLayer = null;
  let esriFallbackLayer = null;
  let activeBaseLayer = "street";
  let googleLoadedTiles = 0;
  let googleTileErrors = 0;
  let markersLayer = null;
  let userMarker = null;
  let userCircle = null;
  const markersByCode = new Map();

  const el = (id) => document.getElementById(id);

  function showToast(msg, durationMs = 2400) {
    const toast = el("toast");
    toast.textContent = msg;
    toast.classList.remove("hidden");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => toast.classList.add("hidden"), durationMs);
  }

  function normText(s) {
    return String(s || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .toLowerCase();
  }

  function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function formatDistance(meters) {
    if (meters == null || Number.isNaN(meters)) return "";
    if (meters < 1000) {
      const m = Math.max(50, Math.round(meters / 50) * 50);
      return `${m}m`;
    }
    return `${(meters / 1000).toFixed(1).replace(".", ",")}km`;
  }

  function statusMeta(status) {
    if (status === "Sap_trong") {
      return { label: "🟡 Sắp trống", pillCls: "status-soon", pinCls: "pin-soon" };
    }
    if (status === "Da_lock") {
      return { label: "🔒 Đã lock (Chốt)", pillCls: "status-locked", pinCls: "pin-locked" };
    }
    if (status === "Da_thue") {
      return { label: "⚪ Đã thuê", pillCls: "status-rented", pinCls: "pin-rented" };
    }
    return { label: "🟢 Còn phòng", pillCls: "status-avail", pinCls: "pin-avail" };
  }

  function precisionMeta(prec) {
    if (prec === "manual" || prec === "exact") {
      return { text: "✅ Đã ghim đúng số nhà / hẻm", cls: "address-tag tag-ok" };
    }
    if (prec === "alley_entry") {
      return { text: "✅ Đã ghim đầu hẻm (chỉ đường vào tận nhà)", cls: "address-tag tag-ok" };
    }
    if (prec === "street") {
      return { text: "📍 Đã ghim trên tuyến đường (bấm Chỉnh ghim nếu lệch)", cls: "address-tag" };
    }
    if (prec === "missing_address") {
      return { text: "⚠️ Thiếu tên đường/số nhà trong Excel (đang đặt tạm tâm quận)", cls: "address-tag tag-warn" };
    }
    return { text: "⚠️ Đang ghim tạm khu vực (bấm Chỉnh ghim để đặt chính xác)", cls: "address-tag tag-warn" };
  }

  function photoSrc(rawUrl) {
    if (!rawUrl) return "";
    if (rawUrl.startsWith("data:") || rawUrl.startsWith("file:")) return rawUrl;
    if (STATE.usingSnapshot && !rawUrl.startsWith("/")) return rawUrl;
    const fullUrl =
      rawUrl.startsWith("/") && STATE.apiBase ? `${STATE.apiBase}${rawUrl}` : rawUrl;
    if (!STATE.pin || STATE.usingSnapshot) return fullUrl;
    const sep = fullUrl.includes("?") ? "&" : "?";
    return `${fullUrl}${sep}pin=${encodeURIComponent(STATE.pin)}`;
  }

  function initMap() {
    map = L.map("map", {
      center: [10.798, 106.665],
      zoom: 14,
      zoomControl: false,
      tap: true
    });

    streetLayer = L.tileLayer(
      "https://mt{s}.google.com/vt/lyrs=m&hl=vi&x={x}&y={y}&z={z}",
      {
        subdomains: ["0", "1", "2", "3"],
        maxZoom: 21,
        attribution: "Google Maps"
      }
    );

    satelliteLayer = L.tileLayer(
      "https://mt{s}.google.com/vt/lyrs=y&hl=vi&x={x}&y={y}&z={z}",
      {
        subdomains: ["0", "1", "2", "3"],
        maxZoom: 21,
        attribution: "Google Vệ tinh"
      }
    );

    esriFallbackLayer = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}",
      {
        maxZoom: 19,
        attribution: "Esri World Street"
      }
    );

    streetLayer.on("tileload", () => {
      googleLoadedTiles += 1;
    });
    streetLayer.on("tileerror", () => {
      googleTileErrors += 1;
      if (
        googleTileErrors >= 6 &&
        googleLoadedTiles === 0 &&
        activeBaseLayer === "street"
      ) {
        activeBaseLayer = "fallback";
        map.removeLayer(streetLayer);
        esriFallbackLayer.addTo(map);
      }
    });

    streetLayer.addTo(map);
    markersLayer = L.layerGroup().addTo(map);

    map.on("click", async (ev) => {
      if (!STATE.editingPinCode) return;
      const code = STATE.editingPinCode;
      const { lat, lng } = ev.latlng;
      await saveRepinLocation(code, lat, lng);
    });
  }

  function toggleMapLayer() {
    if (!map) return;
    STATE.isSatellite = !STATE.isSatellite;
    if (STATE.isSatellite) {
      map.removeLayer(streetLayer);
      map.removeLayer(esriFallbackLayer);
      satelliteLayer.addTo(map);
      activeBaseLayer = "satellite";
      el("layerBtn").classList.add("active");
      el("layerThumb").textContent = "🗺️";
      el("layerCaption").textContent = "Bản đồ";
      showToast("Đã bật nền ảnh vệ tinh Google Maps");
    } else {
      map.removeLayer(satelliteLayer);
      streetLayer.addTo(map);
      activeBaseLayer = "street";
      el("layerBtn").classList.remove("active");
      el("layerThumb").textContent = "🛰️";
      el("layerCaption").textContent = "Vệ tinh";
      showToast("Đã chuyển về bản đồ đường phố Google Maps");
    }
  }

  async function apiFetch(path, options = {}, timeoutMs = 6000) {
    const headers = Object.assign({}, options.headers || {});
    if (STATE.pin) headers["X-Map-Pin"] = STATE.pin;
    const url = path.startsWith("http") ? path : `${STATE.apiBase}${path}`;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, Object.assign({}, options, { headers, signal: ctrl.signal }));
    } finally {
      clearTimeout(timer);
    }
  }

  function b64ToBytes(b64) {
    const bin = atob(String(b64 || ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function decryptCloudEnvelope(envelope, pin) {
    if (!envelope || !envelope.salt || !envelope.iv || !envelope.ct) {
      throw new Error("Invalid encrypted envelope");
    }
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error("Trình duyệt không hỗ trợ WebCrypto AES-256 (cần mở qua HTTPS)");
    }
    const enc = new TextEncoder();
    const keyMaterial = await window.crypto.subtle.importKey(
      "raw",
      enc.encode(String(pin || "").trim()),
      "PBKDF2",
      false,
      ["deriveKey"]
    );
    const aesKey = await window.crypto.subtle.deriveKey(
      {
        name: "PBKDF2",
        salt: b64ToBytes(envelope.salt),
        iterations: Number(envelope.iter || 100000),
        hash: "SHA-256"
      },
      keyMaterial,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
    const plainBuf = await window.crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(envelope.iv) },
      aesKey,
      b64ToBytes(envelope.ct)
    );
    return JSON.parse(new TextDecoder("utf-8").decode(plainBuf));
  }

  function loadMobileEdits() {
    const raw = safeStorageGet(localStorage, MOBILE_EDITS_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_e) {
      return {};
    }
  }

  function saveMobileEdit(code, patch) {
    if (!code) return;
    const all = loadMobileEdits();
    all[code] = Object.assign({}, all[code] || {}, patch || {});
    safeStorageSet(localStorage, MOBILE_EDITS_KEY, JSON.stringify(all));
  }

  function openVaultDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error("IndexedDB unsupported"));
        return;
      }
      const req = window.indexedDB.open(VAULT_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(VAULT_STORE)) {
          db.createObjectStore(VAULT_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
    });
  }

  async function vaultGet(key) {
    try {
      const db = await openVaultDb();
      return await new Promise((resolve) => {
        const tx = db.transaction(VAULT_STORE, "readonly");
        const req = tx.objectStore(VAULT_STORE).get(key);
        req.onsuccess = () => resolve(req.result === undefined ? null : req.result);
        req.onerror = () => resolve(_vaultMemFallback.get(key) || null);
      });
    } catch (_e) {
      return _vaultMemFallback.get(key) || null;
    }
  }

  async function vaultSet(key, val) {
    _vaultMemFallback.set(key, val);
    try {
      const db = await openVaultDb();
      await new Promise((resolve) => {
        const tx = db.transaction(VAULT_STORE, "readwrite");
        tx.objectStore(VAULT_STORE).put(val, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    } catch (_e) {}
  }

  async function importSaleroomPackObject(packObj, sourceLabel = "File cục bộ") {
    if (!packObj || Number(packObj.saleroom_pack) !== 1) {
      throw new Error("Tệp hoặc dữ liệu không đúng định dạng Kho Phòng (.saleroom.json)");
    }
    if (packObj.encrypted && !packObj.envelope) {
      throw new Error("Gói dữ liệu thiếu phần mã hóa.");
    }
    if (!packObj.encrypted && !packObj.payload) {
      throw new Error("Gói dữ liệu phòng bị trống.");
    }
    const packWid = String(packObj.workspace_id || (packObj.payload && packObj.payload.workspace_id) || "").trim().toLowerCase();
    await vaultSet("active_bundle", {
      mode: "imported",
      encrypted: Boolean(packObj.encrypted),
      envelope: packObj.envelope || null,
      payload: packObj.payload || null,
      workspaceId: packWid,
      syncedAt: String(packObj.synced_at || ""),
      ownerHint: String(packObj.owner_hint || ""),
      sourceLabel: String(sourceLabel || "")
    });
    if (packWid) {
      safeStorageSet(localStorage, LAST_CLOUD_WORKSPACE_KEY, packWid);
    }
    STATE.workspaceId = "";
    STATE.preferCloudWorkspace = false;
    safeStorageSet(localStorage, WORKSPACE_STORAGE_KEY, "");
    await loadData(true);
  }

  async function syncFromPcUrl(rawUrl) {
    const syncInput = el("syncServerInput");
    const rawInput = String(rawUrl || "").trim();
    if (!rawInput) {
      throw new Error("Vui lòng dán Link đồng bộ HTTPS (dạng https://....lhr.life) từ phần mềm PC.");
    }

    // Nếu người dùng dán nhầm Mã Kho hoặc link ?kho=... vào ô Sync PC -> tự mở đúng Kho Cloud
    const khoInline = rawInput.match(/[?&#]kho=([a-z0-9\-]+)/i);
    if (khoInline || /^kho-[a-z0-9]+$/i.test(rawInput)) {
      const wid = (khoInline ? khoInline[1] : rawInput).trim().toLowerCase();
      STATE.workspaceId = wid;
      STATE.preferCloudWorkspace = true;
      safeStorageSet(localStorage, WORKSPACE_STORAGE_KEY, wid);
      safeStorageSet(localStorage, LAST_CLOUD_WORKSPACE_KEY, wid);
      await loadData(true);
      return;
    }

    let candidate = rawInput;
    if (/[\s\r\n]/.test(candidate)) {
      const urlMatch = candidate.match(/https?:\/\/[^\s"'<>]+/i);
      if (urlMatch) {
        candidate = urlMatch[0];
      } else {
        if (syncInput) syncInput.value = "";
        throw new Error(
          "⚠️ Nội dung vừa dán là bài viết văn bản (không phải Link)! Hãy qua phần mềm PC mục 'Bản đồ iPhone' → bấm '🔗 Bật Link HTTPS đồng bộ' (link dạng https://....lhr.life sẽ tự copy) rồi dán lại."
        );
      }
    }

    if (!/^https?:\/\//i.test(candidate)) {
      candidate = `https://${candidate}`;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(candidate);
    } catch (_urlErr) {
      if (syncInput) syncInput.value = "";
      throw new Error("Link chưa đúng định dạng (ví dụ đúng: https://abc123.app.lhr.life).");
    }

    const innerSync = parsedUrl.searchParams.get("sync");
    if (innerSync) {
      const cleanInner = /^https?:\/\//i.test(innerSync) ? innerSync : `https://${innerSync}`;
      try {
        parsedUrl = new URL(cleanInner);
      } catch (_innerErr) {
        throw new Error("Link đồng bộ bên trong ?sync= chưa hợp lệ.");
      }
    }

    const host = String(parsedUrl.hostname || "").toLowerCase();
    if (host === "admin.localhost.run") {
      throw new Error(
        "Link admin.localhost.run là link cũ bị lỗi — hãy bấm Tắt rồi Bật lại nút 'Link HTTPS đồng bộ' trên phần mềm PC để lấy link .lhr.life mới!"
      );
    }
    if (!host || (!host.includes(".") && host !== "localhost" && host !== "127.0.0.1")) {
      throw new Error("Tên miền Link chưa hợp lệ (phải có dạng https://xxxx.app.lhr.life).");
    }

    let res;
    try {
      res = await apiFetch(
        `${parsedUrl.origin}/api/export_pack`,
        { headers: { "Bypass-Tunnel-Reminder": "true" } },
        25000
      );
    } catch (_netErr) {
      throw new Error(
        "Không kết nối được tới Link đồng bộ PC (kiểm tra nút 'Link HTTPS đồng bộ' trên máy tính đang bật xanh, hoặc dùng Cách 1: Chọn file .saleroom.json)."
      );
    }

    if (!res.ok) {
      throw new Error(`Máy tính chưa bật Link đồng bộ hoặc lỗi HTTP ${res.status}`);
    }
    const packObj = await res.json();
    await importSaleroomPackObject(packObj, parsedUrl.origin);
    showToast(`✅ Đã đồng bộ ${packObj.room_count || 0} phòng vào bộ nhớ điện thoại!`, 3200);
  }

  function showConnectOverlay(errorMsg = "") {
    el("pinOverlay").classList.add("hidden");
    const errEl = el("connectError");
    if (errorMsg) {
      errEl.textContent = errorMsg;
      errEl.classList.remove("hidden");
    } else {
      errEl.classList.add("hidden");
    }
    if (STATE.workspaceId) el("workspaceIdInput").value = STATE.workspaceId;
    el("cancelConnectBtn").classList.toggle("hidden", STATE.rooms.length === 0);
    el("connectOverlay").classList.remove("hidden");
  }

  function showPinOverlayForCloud(tagLabel, showError) {
    el("connectOverlay").classList.add("hidden");
    const tagEl = el("pinWorkspaceTag");
    if (tagEl) {
      tagEl.textContent = tagLabel || "";
      tagEl.classList.toggle("hidden", !tagLabel);
    }
    const swBtn = el("pinSwitchSourceBtn");
    if (swBtn) swBtn.classList.toggle("hidden", !STATE.isCloudMode);
    el("pinError").classList.toggle("hidden", !showError);
    el("pinOverlay").classList.remove("hidden");
    updateLockPinButtonVisibility();
  }

  function updateLockPinButtonVisibility() {
    const lockBtn = el("lockPinBtn");
    if (lockBtn) {
      lockBtn.classList.toggle("hidden", !(STATE.isCloudMode || STATE.pin));
    }
    const switchBtn = el("switchSourceBtn");
    if (switchBtn) {
      switchBtn.classList.toggle("hidden", !STATE.isCloudMode);
    }
  }

  function _bundlesShareSameOwner(localRooms, cloudRooms) {
    if (!Array.isArray(localRooms) || !Array.isArray(cloudRooms) || !localRooms.length || !cloudRooms.length) {
      return false;
    }
    const cloudByCode = new Map();
    for (const cr of cloudRooms) {
      const code = String((cr && cr.ma_phong) || "").trim().toUpperCase();
      if (code) cloudByCode.set(code, cr);
    }
    let matches = 0;
    for (const lr of localRooms) {
      const code = String((lr && lr.ma_phong) || "").trim().toUpperCase();
      if (!code || !cloudByCode.has(code)) continue;
      const cr = cloudByCode.get(code);
      const lp = Number(lr.gia_vnd || 0);
      const cp = Number(cr.gia_vnd || 0);
      const la = normText(lr.dia_chi_goc || lr.khu_vuc || "").trim();
      const ca = normText(cr.dia_chi_goc || cr.khu_vuc || "").trim();
      if ((lp > 0 && lp === cp) || (la.length >= 6 && la === ca)) {
        matches += 1;
      }
    }
    return matches >= Math.min(2, localRooms.length);
  }

  async function loadData(fitToPins = true, options = {}) {
    const manualRefresh = Boolean(options && options.manualRefresh);
    // Tầng 1: File xuất Offline độc lập (BanDoSale_iPhone.html)
    if (STATE.isStandalone && window.__STANDALONE_DATA__) {
      applyPayload(window.__STANDALONE_DATA__, fitToPins);
      return;
    }

    // Tầng 2: Chế độ Mobile PWA đa người dùng (IndexedDB riêng theo từng điện thoại / Mã Kho riêng)
    if (STATE.isCloudMode) {
      if (STATE.pendingSyncUrl) {
        const syncTarget = STATE.pendingSyncUrl;
        STATE.pendingSyncUrl = "";
        try {
          await syncFromPcUrl(syncTarget);
          return;
        } catch (syncErr) {
          showConnectOverlay(String(syncErr && syncErr.message ? syncErr.message : "Không hút được dữ liệu từ link PC."));
          return;
        }
      }

      const savedBundle = await vaultGet("active_bundle");
      let wid = String(STATE.workspaceId || "").trim().toLowerCase();

      // Nhánh A: Điện thoại đang giữ Gói Kho Phòng đã nạp (.saleroom.json hoặc Đồng bộ từ PC)
      if (savedBundle && savedBundle.mode === "imported" && !STATE.preferCloudWorkspace) {
        if (manualRefresh) {
          const srcLabel = String(savedBundle.sourceLabel || "").trim();
          if (/^https?:\/\//i.test(srcLabel)) {
            try {
              const liveUrl = `${srcLabel.replace(/\/+$/, "")}/api/export_pack`;
              const liveRes = await apiFetch(
                liveUrl,
                { cache: "no-store", headers: { "Bypass-Tunnel-Reminder": "true" } },
                6000
              );
              if (liveRes.ok) {
                const freshPack = await liveRes.json();
                await importSaleroomPackObject(freshPack, srcLabel);
                showToast(`✅ Đã đồng bộ ${freshPack.room_count || STATE.rooms.length} phòng mới từ Máy tính!`, 3000);
                return;
              }
            } catch (_pcErr) {}
          }
        }

        el("connectOverlay").classList.add("hidden");
        let localPayload = null;
        if (!savedBundle.encrypted && savedBundle.payload) {
          localPayload = savedBundle.payload;
        } else if (savedBundle.encrypted && savedBundle.envelope) {
          const label = savedBundle.ownerHint
            ? `Kho riêng: ${savedBundle.ownerHint}`
            : "Kho dữ liệu trên điện thoại";
          if (!STATE.pin) {
            showPinOverlayForCloud(label, false);
            return;
          }
          try {
            const decrypted = await decryptCloudEnvelope(savedBundle.envelope, STATE.pin);
            if (decrypted && decrypted.ok) {
              localPayload = decrypted;
            } else {
              throw new Error("Decrypted payload invalid");
            }
          } catch (_decErr) {
            STATE.pin = "";
            safeStorageSet(localStorage, PIN_STORAGE_KEY, "");
            safeStorageSet(sessionStorage, "sale_map_pin", "");
            showPinOverlayForCloud(label, STATE.pinAttempted);
            return;
          }
        }

        if (localPayload) {
          const explicitWid = String(
            savedBundle.workspaceId ||
              STATE.workspaceId ||
              safeStorageGet(localStorage, LAST_CLOUD_WORKSPACE_KEY) ||
              ""
          )
            .trim()
            .toLowerCase();
          let probeWid = explicitWid;
          let isImplicitIndexProbe = false;

          if (!probeWid && savedBundle.encrypted && STATE.pin) {
            try {
              const idxRes = await apiFetch(
                `./workspaces/index.json?t=${Date.now()}`,
                { cache: "no-store" },
                4000
              );
              if (idxRes.ok) {
                const idxJson = await idxRes.json();
                probeWid = String((idxJson && idxJson.owner_workspace_id) || "").trim().toLowerCase();
                isImplicitIndexProbe = Boolean(probeWid);
              }
            } catch (_idxErr) {}
          }

          if (probeWid && STATE.pin) {
            try {
              const probeRes = await apiFetch(
                `./workspaces/${encodeURIComponent(probeWid)}/rooms.enc.json?t=${Date.now()}`,
                { cache: "no-store" },
                7000
              );
              if (probeRes.ok) {
                const probeEnvelope = await probeRes.json();
                const cloudDecrypted = await decryptCloudEnvelope(probeEnvelope, STATE.pin);
                const localRooms = Array.isArray(localPayload.rooms) ? localPayload.rooms : [];
                const cloudRooms = Array.isArray(cloudDecrypted && cloudDecrypted.rooms)
                  ? cloudDecrypted.rooms
                  : [];
                if (cloudDecrypted && cloudDecrypted.ok) {
                  const canUpgrade = !isImplicitIndexProbe
                    ? manualRefresh || cloudRooms.length >= localRooms.length
                    : _bundlesShareSameOwner(localRooms, cloudRooms) &&
                      (manualRefresh || cloudRooms.length >= localRooms.length);
                  if (canUpgrade) {
                    STATE.workspaceId = probeWid;
                    STATE.preferCloudWorkspace = true;
                    STATE.usingSnapshot = false;
                    STATE.pinAttempted = false;
                    safeStorageSet(localStorage, PIN_STORAGE_KEY, STATE.pin);
                    safeStorageSet(sessionStorage, "sale_map_pin", STATE.pin);
                    safeStorageSet(localStorage, WORKSPACE_STORAGE_KEY, probeWid);
                    safeStorageSet(localStorage, LAST_CLOUD_WORKSPACE_KEY, probeWid);
                    await vaultSet("active_bundle", null);
                    await vaultSet(`cloud_cache_${probeWid}`, probeEnvelope);
                    el("connectOverlay").classList.add("hidden");
                    el("pinError").classList.add("hidden");
                    el("pinOverlay").classList.add("hidden");
                    applyPayload(cloudDecrypted, fitToPins);
                    updateLockPinButtonVisibility();
                    showToast(
                      `✅ Đã đồng bộ ${STATE.rooms.length} phòng (cập nhật ${cloudDecrypted.synced_at || "mới nhất"})!`,
                      3000
                    );
                    return;
                  }
                }
              }
            } catch (_upgradeErr) {}
          }

          STATE.usingSnapshot = false;
          STATE.pinAttempted = false;
          if (savedBundle.encrypted && STATE.pin) {
            safeStorageSet(localStorage, PIN_STORAGE_KEY, STATE.pin);
            safeStorageSet(sessionStorage, "sale_map_pin", STATE.pin);
          }
          el("pinError").classList.add("hidden");
          el("pinOverlay").classList.add("hidden");
          applyPayload(localPayload, fitToPins);
          updateLockPinButtonVisibility();
          if (manualRefresh) {
            showToast(
              `📦 Đang xem gói file tĩnh (${STATE.rooms.length} phòng) — bấm Danh sách ▾ → 🔄 Đổi Kho để nhập Mã Kho Cloud!`,
              3600
            );
          }
          return;
        }
      }

      // Nhánh B: Điện thoại đang gắn Mã Kho Cloud riêng (`?kho=...`)
      if (wid) {
        let envelope = null;
        let notFound = false;
        let fromOfflineCache = false;
        try {
          const res = await apiFetch(
            `./workspaces/${encodeURIComponent(wid)}/rooms.enc.json?t=${Date.now()}`,
            { cache: "no-store" },
            7000
          );
          if (res.status === 404) {
            notFound = true;
          } else if (res.ok) {
            envelope = await res.json();
            await vaultSet(`cloud_cache_${wid}`, envelope);
          }
        } catch (_netErr) {
          // Mất sóng 4G -> đọc từ IndexedDB
        }

        if (!envelope && !notFound) {
          envelope = await vaultGet(`cloud_cache_${wid}`);
          fromOfflineCache = Boolean(envelope);
        }

        if (notFound) {
          STATE.workspaceId = "";
          STATE.preferCloudWorkspace = false;
          safeStorageSet(localStorage, WORKSPACE_STORAGE_KEY, "");
          showConnectOverlay(`Không tìm thấy Mã Kho '${wid}'. Hãy kiểm tra lại Mã Kho hoặc nạp file .saleroom.json.`);
          return;
        }

        if (!envelope) {
          showConnectOverlay(`Chưa tải được dữ liệu của Mã Kho '${wid}'. Hãy kiểm tra mạng 4G và thử lại.`);
          return;
        }

        if (!STATE.pin) {
          showPinOverlayForCloud(`Mã Kho: ${wid}`, false);
          return;
        }

        try {
          const decrypted = await decryptCloudEnvelope(envelope, STATE.pin);
          if (decrypted && decrypted.ok) {
            STATE.usingSnapshot = false;
            STATE.pinAttempted = false;
            safeStorageSet(localStorage, PIN_STORAGE_KEY, STATE.pin);
            safeStorageSet(sessionStorage, "sale_map_pin", STATE.pin);
            safeStorageSet(localStorage, WORKSPACE_STORAGE_KEY, wid);
            safeStorageSet(localStorage, LAST_CLOUD_WORKSPACE_KEY, wid);
            await vaultSet("active_bundle", null);
            el("connectOverlay").classList.add("hidden");
            el("pinError").classList.add("hidden");
            el("pinOverlay").classList.add("hidden");
            applyPayload(decrypted, fitToPins);
            updateLockPinButtonVisibility();
            if (fromOfflineCache) {
              showToast(`📶 Mất mạng — đang mở ${STATE.rooms.length} phòng lưu sẵn (${wid})`, 2800);
            } else if (manualRefresh) {
              showToast(`✅ Đã đồng bộ ${STATE.rooms.length} phòng (cập nhật ${decrypted.synced_at || "mới nhất"})!`, 3000);
            }
            return;
          }
        } catch (_decErr) {
          STATE.pin = "";
          safeStorageSet(localStorage, PIN_STORAGE_KEY, "");
          safeStorageSet(sessionStorage, "sale_map_pin", "");
          showPinOverlayForCloud(`Mã Kho: ${wid}`, STATE.pinAttempted);
          return;
        }
      }

      // Nhánh C: Người dùng mới hoàn toàn (chưa có Mã Kho & chưa nạp gói nào) -> hiện màn Kết nối (0 phòng)
      showConnectOverlay("");
      return;
    }

    // Tầng 3: Kết nối máy chủ SaleMapServer (http:// / https:// hoặc thử nối 127.0.0.1:18766 khi mở file://)
    const probeTimeout = STATE.isFileProtocol ? 1400 : 6000;
    try {
      const authRes = await apiFetch("/api/auth_check", { cache: "no-store" }, probeTimeout);
      const authJson = await authRes.json();
      if (authJson.pin_required && !authJson.authorized) {
        if (STATE.isFileProtocol) {
          throw new Error("Local file:// falls back to rooms_snapshot.js");
        }
        el("pinOverlay").classList.remove("hidden");
        return;
      }

      const res = await apiFetch("/api/rooms", { cache: "no-store" }, probeTimeout);
      if (res.status === 401) {
        if (STATE.isFileProtocol) {
          throw new Error("Local file:// falls back to rooms_snapshot.js");
        }
        el("pinOverlay").classList.remove("hidden");
        return;
      }
      const data = await res.json();
      if (data && data.ok) {
        STATE.usingSnapshot = false;
        if (STATE.pin) {
          safeStorageSet(localStorage, PIN_STORAGE_KEY, STATE.pin);
          safeStorageSet(sessionStorage, "sale_map_pin", STATE.pin);
        }
        el("pinOverlay").classList.add("hidden");
        applyPayload(data, fitToPins);
        updateLockPinButtonVisibility();
        if (manualRefresh) {
          showToast(`✅ Đã đồng bộ ${STATE.rooms.length} phòng từ Máy tính!`, 2600);
        }
        return;
      }
    } catch (_err) {
      // Sẽ thử Tầng 4 nếu có rooms_snapshot.js
    }

    // Tầng 4: Dự phòng tự động khi bấm đúp mở trực tiếp D:/autoupdate/sale_map/index.html
    if (window.__ROOMS_SNAPSHOT__ && Array.isArray(window.__ROOMS_SNAPSHOT__.rooms)) {
      STATE.usingSnapshot = true;
      const snap = JSON.parse(JSON.stringify(window.__ROOMS_SNAPSHOT__));
      snap.rooms = snap.rooms.map((r) => ({
        ...r,
        photo_urls: Array.isArray(r.local_photo_urls) && r.local_photo_urls.length
          ? r.local_photo_urls
          : r.photo_urls
      }));
      el("pinOverlay").classList.add("hidden");
      applyPayload(snap, fitToPins);
      showToast("Đang xem dữ liệu từ data.xlsx (mở App để chỉnh ghim trực tiếp)", 2800);
      return;
    }

    showToast("Chưa bật Trợ lý hoặc chưa có dữ liệu phòng");
  }

  function applyPayload(data, fitToPins) {
    if (data && typeof data.chat_api_url === "string" && data.chat_api_url.trim()) {
      const savedOverride = safeStorageGet(localStorage, CHAT_API_STORAGE_KEY).trim();
      if (!savedOverride) {
        STATE.chatApiUrl = data.chat_api_url.trim().replace(/\/+$/, "");
      }
    }
    let rooms = Array.isArray(data.rooms) ? data.rooms : [];
    if (STATE.isCloudMode) {
      const mobileEdits = loadMobileEdits();
      rooms = rooms.map((r) => {
        const patch = mobileEdits[r.ma_phong];
        return patch ? Object.assign({}, r, patch) : r;
      });
    }
    STATE.rooms = rooms;
    STATE.districts = (data.stats && data.stats.districts) || [];

    const readOnly = STATE.isStandalone || STATE.usingSnapshot;
    el("repinBtn").classList.toggle("hidden", readOnly);
    el("editAddrBtn").classList.toggle("hidden", readOnly || STATE.isCloudMode);
    const editLandlord = el("editLandlordBtn");
    if (editLandlord) editLandlord.classList.toggle("hidden", readOnly);
    el("statusSwitchRow").classList.toggle("hidden", readOnly);
    const delMapBtn = el("deleteRoomMapBtn");
    if (delMapBtn) delMapBtn.classList.toggle("hidden", readOnly || STATE.isCloudMode);
    el("refreshBtn").classList.toggle("hidden", STATE.isStandalone);
    updateLockPinButtonVisibility();
    updateAiModeBadge();

    if (STATE.aiFilteredCodes && STATE.aiFilteredCodes.size > 0) {
      const existingCodes = new Set(STATE.rooms.map((r) => r.ma_phong));
      for (const c of Array.from(STATE.aiFilteredCodes)) {
        if (!existingCodes.has(c)) STATE.aiFilteredCodes.delete(c);
      }
      if (STATE.aiFilteredCodes.size === 0) {
        STATE.aiFilteredCodes = null;
        const bar = el("aiMapFilterBar");
        if (bar) bar.classList.add("hidden");
      }
    }

    buildFilterChips();
    applyFilters(fitToPins);
    if (STATE.selectedCode) {
      const still = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
      if (still) openRoomSheet(still, false);
      else closeRoomSheet();
    }
  }

  function buildFilterChips() {
    const strip = el("filterStrip");
    strip.innerHTML = "";
    const lockedCount = STATE.rooms.filter((r) => r.tinh_trang_phong === "Da_lock").length;

    const defs = [];
    if (STATE.aiFilteredCodes && STATE.aiFilteredCodes.size > 0) {
      defs.push({
        label: `🤖 Đang lọc ${STATE.aiFilteredCodes.size} phòng AI (✕ Bỏ lọc)`,
        isActive: true,
        activeCls: "chip-ai-filter",
        onClick: () => clearAiMapFilter()
      });
    }
    defs.push({
      label: "🟢 Còn trống",
      isActive: STATE.onlyAvailable && !STATE.lockedOnly,
      activeCls: "active-green",
      onClick: () => {
        STATE.lockedOnly = false;
        STATE.onlyAvailable = !STATE.onlyAvailable;
        buildFilterChips();
        applyFilters(false);
      }
    });
    if (lockedCount > 0 || STATE.lockedOnly) {
      defs.push({
        label: `🔒 Đã lock (${lockedCount})`,
        isActive: STATE.lockedOnly,
        activeCls: "active-locked",
        onClick: () => {
          STATE.lockedOnly = !STATE.lockedOnly;
          if (STATE.lockedOnly) STATE.onlyAvailable = false;
          buildFilterChips();
          applyFilters(true);
        }
      });
    }
    defs.push({
      label: "📋 Tất cả",
      isActive: !STATE.onlyAvailable && !STATE.lockedOnly && !STATE.districtFilter && !STATE.priceFilter && !STATE.tagFilter && !STATE.aiFilteredCodes,
      activeCls: "active",
      onClick: () => {
        STATE.onlyAvailable = false;
        STATE.lockedOnly = false;
        STATE.districtFilter = "";
        STATE.priceFilter = "";
        STATE.tagFilter = "";
        STATE.aiFilteredCodes = null;
        const bar = el("aiMapFilterBar");
        if (bar) bar.classList.add("hidden");
        buildFilterChips();
        applyFilters(true);
      }
    });

    STATE.districts.forEach((dist) => {
      defs.push({
        label: dist,
        isActive: STATE.districtFilter === dist,
        activeCls: "active",
        onClick: () => {
          STATE.districtFilter = STATE.districtFilter === dist ? "" : dist;
          buildFilterChips();
          applyFilters(true);
        }
      });
    });

    [
      { id: "lt4", label: "Dưới 4tr" },
      { id: "4to6", label: "4 – 6tr" },
      { id: "gt6", label: "Trên 6tr" }
    ].forEach((pr) => {
      defs.push({
        label: pr.label,
        isActive: STATE.priceFilter === pr.id,
        activeCls: "active",
        onClick: () => {
          STATE.priceFilter = STATE.priceFilter === pr.id ? "" : pr.id;
          buildFilterChips();
          applyFilters(false);
        }
      });
    });

    [
      { key: "thang_may", label: "🛗 Thang máy" },
      { key: "nuoi_pet", label: "🐾 Nuôi pet" },
      { key: "may_giat", label: "🧺 Máy giặt" },
      { key: "gio_tu_do", label: "🔑 Giờ tự do" }
    ].forEach((tg) => {
      defs.push({
        label: tg.label,
        isActive: STATE.tagFilter === tg.key,
        activeCls: "active",
        onClick: () => {
          STATE.tagFilter = STATE.tagFilter === tg.key ? "" : tg.key;
          buildFilterChips();
          applyFilters(false);
        }
      });
    });

    defs.forEach((d) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip" + (d.isActive ? ` ${d.activeCls}` : "");
      btn.textContent = d.label;
      btn.addEventListener("click", d.onClick);
      strip.appendChild(btn);
    });
  }

  function matchesFilters(room) {
    if (STATE.aiFilteredCodes && STATE.aiFilteredCodes.size > 0) {
      if (!STATE.aiFilteredCodes.has(room.ma_phong)) return false;
    }
    if (STATE.lockedOnly) {
      if (room.tinh_trang_phong !== "Da_lock") return false;
    } else if (STATE.onlyAvailable) {
      if (room.tinh_trang_phong === "Da_thue") return false;
      if (room.tinh_trang_phong === "Da_lock" && room.ma_phong !== STATE.selectedCode) return false;
    }
    if (STATE.districtFilter && room.quan !== STATE.districtFilter) return false;

    if (STATE.priceFilter) {
      const vnd = room.gia_vnd;
      if (vnd == null) return false;
      if (STATE.priceFilter === "lt4" && vnd >= 4000000) return false;
      if (STATE.priceFilter === "4to6" && (vnd < 4000000 || vnd > 6000000)) return false;
      if (STATE.priceFilter === "gt6" && vnd <= 6000000) return false;
    }

    if (STATE.tagFilter) {
      const hasTag = (room.quick_tags || []).some((t) => t.key === STATE.tagFilter);
      if (!hasTag) return false;
    }

    if (STATE.searchText) {
      const q = normText(STATE.searchText);
      const hay = normText(
        [
          room.ma_phong,
          room.dia_chi_goc,
          room.ten_duong,
          room.quan,
          room.gia_hien_thi,
          room.lien_he_chu_nha,
          ...(room.tien_ich_list || [])
        ].join(" ")
      );
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function applyFilters(fitToPins) {
    let list = STATE.rooms.filter(matchesFilters);
    if (STATE.userLoc) {
      list = list.map((r) => ({
        ...r,
        _dist: haversineMeters(STATE.userLoc.lat, STATE.userLoc.lon, r.lat, r.lon)
      }));
      if (STATE.sortByNearest) {
        list.sort((a, b) => (a._dist || 9e9) - (b._dist || 9e9));
      }
    }
    STATE.filteredRooms = list;
    el("roomCountBadge").textContent = `${list.length} phòng`;
    renderMarkers(fitToPins);
    renderDrawerList();
  }

  function renderMarkers(fitToPins) {
    if (!markersLayer) return;
    markersLayer.clearLayers();
    markersByCode.clear();

    const bounds = [];
    STATE.filteredRooms.forEach((room) => {
      const meta = statusMeta(room.tinh_trang_phong);
      const selectedCls = room.ma_phong === STATE.selectedCode ? " pin-selected" : "";
      const isMissing = room.geo_precision === "missing_address";
      const missingCls = isMissing ? " pin-missing" : "";
      const rawPin = room.gia_pin || room.ma_phong;
      const lockPrefix = room.tinh_trang_phong === "Da_lock" ? "🔒 " : "";
      const pinLabel = isMissing ? `❓ ${lockPrefix}${rawPin}` : `${lockPrefix}${rawPin}`;
      const icon = L.divIcon({
        className: "price-pin-wrapper",
        html: `<div class="price-pin ${meta.pinCls}${missingCls}${selectedCls}">${escapeHtml(pinLabel)}</div>`,
        iconSize: null,
        iconAnchor: [32, 30]
      });
      const marker = L.marker([room.lat, room.lon], { icon });
      marker.on("click", () => {
        if (STATE.editingPinCode) return;
        openRoomSheet(room, true);
      });
      marker.addTo(markersLayer);
      markersByCode.set(room.ma_phong, marker);
      bounds.push([room.lat, room.lon]);
    });

    if (fitToPins && bounds.length > 0 && map) {
      if (bounds.length === 1) {
        map.setView(bounds[0], 16);
      } else {
        map.fitBounds(bounds, { padding: [90, 52], maxZoom: 16 });
      }
    }
  }

  function openRoomSheet(room, panMap = true) {
    STATE.selectedCode = room.ma_phong;
    el("listDrawer").classList.add("hidden");
    renderMarkers(false);
    if (panMap && map) {
      map.panTo([room.lat, room.lon], { animate: true });
    }

    const meta = statusMeta(room.tinh_trang_phong);
    el("sheetCode").textContent = room.ma_phong;
    const statusPill = el("sheetStatusPill");
    statusPill.textContent = meta.label;
    statusPill.className = `status-pill ${meta.pillCls}`;

    const distPill = el("sheetDistancePill");
    if (STATE.userLoc) {
      const d = haversineMeters(STATE.userLoc.lat, STATE.userLoc.lon, room.lat, room.lon);
      distPill.textContent = `Cách bạn ${formatDistance(d)}`;
      distPill.classList.remove("hidden");
    } else {
      distPill.classList.add("hidden");
    }

    el("sheetPrice").textContent = room.gia_hien_thi || "Liên hệ báo giá";
    el("sheetAddress").textContent = room.dia_chi_goc;
    const pm = precisionMeta(room.geo_precision);
    const pTag = el("sheetPrecisionTag");
    pTag.textContent = pm.text;
    pTag.className = pm.cls;

    el("gmapsBtn").href = room.google_maps_url || "#";
    el("appleMapsBtn").href = room.apple_maps_url || "#";

    document.querySelectorAll("#statusSwitchRow .seg-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.status === room.tinh_trang_phong);
    });

    const lockBanner = el("lockedInfoBanner");
    if (lockBanner) {
      const isLocked = room.tinh_trang_phong === "Da_lock";
      lockBanner.classList.toggle("hidden", !isLocked);
      if (isLocked) {
        el("lockedBannerNote").textContent = room.ghi_chu_lock || "Đã khóa giữ phòng trên bản đồ";
        el("lockedBannerTime").textContent = room.thoi_gian_lock || "";
      }
      const unlockBtn = el("unlockRoomBtn");
      if (unlockBtn) unlockBtn.classList.toggle("hidden", STATE.isStandalone || STATE.usingSnapshot);
    }
    const openLockBtn = el("openLockModalBtn");
    if (openLockBtn) {
      openLockBtn.textContent =
        room.tinh_trang_phong === "Da_lock"
          ? "✏️ Sửa ghi chú / Báo Lock lại"
          : "🔒 Báo Lock & Khóa phòng đã chốt";
    }

    const photos = room.photo_urls || [];
    const photoSection = el("photoSection");
    const carousel = el("photoCarousel");
    carousel.innerHTML = "";
    if (photos.length > 0) {
      photoSection.classList.remove("hidden");
      el("photoCountLabel").textContent = String(photos.length);
      photos.forEach((rawUrl, idx) => {
        const img = document.createElement("img");
        img.className = "photo-thumb";
        img.loading = "lazy";
        img.src = photoSrc(rawUrl);
        img.alt = `Ảnh phòng ${room.ma_phong} #${idx + 1}`;
        img.addEventListener("click", () => openLightbox(photos, idx));
        carousel.appendChild(img);
      });
    } else {
      photoSection.classList.add("hidden");
    }

    const fees = room.fees || {};
    const feeItems = [
      { label: "⚡ Điện", val: fees.dien || "Theo giá nhà" },
      { label: "💧 Nước", val: fees.nuoc || "Theo giá nhà" },
      { label: "🛵 Gửi xe", val: fees.xe || "Trao đổi khi xem" },
      { label: "🧾 Phí DV / Khác", val: fees.khac || "Không / Theo thỏa thuận" },
      {
        label: "📶 Wifi / Rác",
        val: [fees.internet, fees.rac].filter(Boolean).join(" | ") || "Theo thỏa thuận"
      },
      { label: "📐 Diện tích", val: room.dien_tich || "Xem thực tế" }
    ];
    const feeGrid = el("feeGrid");
    feeGrid.innerHTML = "";
    feeItems.forEach((f) => {
      const box = document.createElement("div");
      box.className = "fee-cell";
      const isFree = /miễn\s*phí|free/i.test(f.val);
      box.innerHTML = `
        <div class="fee-label">${escapeHtml(f.label)}</div>
        <div class="fee-val${isFree ? " free" : ""}">${escapeHtml(f.val)}</div>
      `;
      feeGrid.appendChild(box);
    });

    const amList = el("amenityList");
    amList.innerHTML = "";
    const items = room.tien_ich_list || [];
    if (items.length > 0) {
      el("amenitySection").classList.remove("hidden");
      items.forEach((txt) => {
        const li = document.createElement("li");
        li.textContent = txt;
        amList.appendChild(li);
      });
    } else {
      el("amenitySection").classList.add("hidden");
    }

    const contactText = String(room.lien_he_chu_nha || "").trim();
    const contactEl = el("sheetContactText");
    const editLandlordBtn = el("editLandlordBtn");
    const callBtn = el("callBtn");
    const digits = contactText.replace(/\D/g, "");

    if (!contactText) {
      contactEl.textContent = "Chưa lưu SĐT chủ nhà";
      contactEl.classList.add("is-missing");
      if (editLandlordBtn) editLandlordBtn.textContent = "✏️ Nhập SĐT";
      callBtn.classList.add("hidden");
    } else if (digits.length >= 9) {
      contactEl.textContent = contactText;
      contactEl.classList.remove("is-missing");
      if (editLandlordBtn) editLandlordBtn.textContent = "✏️ Sửa";
      callBtn.href = `tel:${digits.slice(0, 11)}`;
      callBtn.classList.remove("hidden");
    } else {
      contactEl.textContent = `${contactText} (chưa có số)`;
      contactEl.classList.add("is-missing");
      if (editLandlordBtn) editLandlordBtn.textContent = "✏️ Thêm số";
      callBtn.classList.add("hidden");
    }

    el("roomSheet").classList.remove("hidden");
    el("sheetScrollBody").scrollTop = 0;
  }

  function closeRoomSheet() {
    el("roomSheet").classList.add("hidden");
    STATE.selectedCode = null;
    applyFilters(false);
  }

  function renderDrawerList() {
    const body = el("drawerBody");
    el("drawerCount").textContent = String(STATE.filteredRooms.length);
    body.innerHTML = "";
    if (STATE.filteredRooms.length === 0) {
      body.innerHTML = `<div style="text-align:center;padding:30px;color:#64748b;">Không có phòng nào khớp bộ lọc hiện tại.</div>`;
      return;
    }

    STATE.filteredRooms.forEach((room) => {
      const meta = statusMeta(room.tinh_trang_phong);
      const card = document.createElement("div");
      card.className = "room-card";
      const thumb = (room.photo_urls && room.photo_urls[0]) ? photoSrc(room.photo_urls[0]) : "";
      const distStr =
        STATE.userLoc && room._dist != null ? ` • 📍 ${formatDistance(room._dist)}` : "";
      const feeHint = [
        room.fees && room.fees.dien ? `Điện ${room.fees.dien}` : "",
        room.fees && room.fees.nuoc ? `Nước ${room.fees.nuoc}` : ""
      ]
        .filter(Boolean)
        .join(" | ");

      card.innerHTML = `
        ${
          thumb
            ? `<img class="room-card-img" src="${escapeHtml(thumb)}" alt="${escapeHtml(room.ma_phong)}" loading="lazy" />`
            : `<div class="room-card-img" style="display:flex;align-items:center;justify-content:center;font-weight:800;color:#475569;">${escapeHtml(room.ma_phong)}</div>`
        }
        <div class="room-card-info">
          <div class="room-card-top">
            <span class="room-code-badge">${escapeHtml(room.ma_phong)}</span>
            <span class="room-card-price">${escapeHtml(room.gia_hien_thi)}</span>
          </div>
          <div class="room-card-addr">${escapeHtml(room.dia_chi_goc)}</div>
          <div class="room-card-meta">${escapeHtml(meta.label)}${escapeHtml(distStr)}</div>
          <div class="room-card-meta">${escapeHtml(feeHint || "Chạm để xem chi tiết & chỉ đường")}</div>
        </div>
      `;
      card.addEventListener("click", () => {
        el("listDrawer").classList.add("hidden");
        openRoomSheet(room, true);
        if (map) map.setView([room.lat, room.lon], 16, { animate: true });
      });
      body.appendChild(card);
    });
  }

  async function saveRepinLocation(code, lat, lng) {
    STATE.editingPinCode = null;
    el("pinEditBanner").classList.add("hidden");
    const target = STATE.rooms.find((r) => r.ma_phong === code);
    if (STATE.isCloudMode) {
      const rLat = Math.round(Number(lat) * 1e6) / 1e6;
      const rLon = Math.round(Number(lng) * 1e6) / 1e6;
      saveMobileEdit(code, { lat: rLat, lon: rLon, geo_precision: "manual" });
      if (target) {
        target.lat = rLat;
        target.lon = rLon;
        target.geo_precision = "manual";
      }
      applyFilters(false);
      if (target) openRoomSheet(target, true);
      showToast(`📱 Đã lưu ghim mới cho ${code} trên điện thoại!`);
      return;
    }
    try {
      const res = await apiFetch(`/api/rooms/${encodeURIComponent(code)}/pin`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lat, lon: lng })
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        showToast(json.error || "Không lưu được vị trí mới");
        return;
      }
      if (target) {
        target.lat = json.lat;
        target.lon = json.lon;
        target.geo_precision = "manual";
      }
      applyFilters(false);
      if (target) openRoomSheet(target, true);
      showToast(`✅ Đã lưu ghim chính xác cho phòng ${code}!`);
    } catch (_e) {
      showToast("Lỗi mạng khi lưu vị trí ghim");
    }
  }

  function formatNowLockTimestamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())} ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
  }

  function buildLockReportText(room, noteOverride, timeOverride) {
    const note =
      String(noteOverride !== undefined ? noteOverride : room.ghi_chu_lock || "").trim() ||
      "Đã nhận cọc giữ phòng";
    const ts = String(timeOverride || room.thoi_gian_lock || formatNowLockTimestamp()).trim();
    const lines = [
      `🔒 BÁO LOCK PHÒNG — ${room.ma_phong}`,
      `📍 Đ/c: ${room.dia_chi_goc || room.ten_duong || room.quan || ""}`,
      `💰 Giá: ${room.gia_hien_thi || "Liên hệ"}`
    ];
    if (room.dien_tich) lines.push(`📐 Diện tích: ${room.dien_tich}`);
    lines.push(`📝 Trạng thái: ${note}`);
    if (room.lien_he_sale) lines.push(`👤 Sale chốt: ${room.lien_he_sale}`);
    lines.push(`⏰ Thời gian lock: ${ts}`);
    return lines.join("\n");
  }

  function refreshLockModalPreview(room) {
    const input = el("lockNoteInput");
    const preview = el("lockMsgPreview");
    if (!room || !preview) return;
    const note = input ? input.value.trim() : "";
    preview.textContent = buildLockReportText(room, note, formatNowLockTimestamp());
    document.querySelectorAll(".lock-preset-chip").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.note === note);
    });
  }

  function openLockRoomModal(room) {
    if (!room) return;
    el("lockModalCode").textContent = room.ma_phong;
    const input = el("lockNoteInput");
    if (input) {
      input.value = room.ghi_chu_lock || "Đã nhận cọc giữ phòng";
    }
    refreshLockModalPreview(room);
    el("lockRoomModal").classList.remove("hidden");
  }

  function closeLockRoomModal() {
    const modal = el("lockRoomModal");
    if (modal) modal.classList.add("hidden");
  }

  async function updateRoomStatus(code, newStatus, extra = {}) {
    if (STATE.isStandalone || STATE.usingSnapshot) return false;
    const target = STATE.rooms.find((r) => r.ma_phong === code);
    const isLock = newStatus === "Da_lock";
    const lockNote = isLock ? String(extra.ghi_chu_lock || "").trim() : "";
    const lockTime = isLock ? String(extra.thoi_gian_lock || formatNowLockTimestamp()).trim() : "";

    if (STATE.isCloudMode) {
      saveMobileEdit(code, {
        tinh_trang_phong: newStatus,
        ghi_chu_lock: lockNote,
        thoi_gian_lock: lockTime
      });
      if (target) {
        target.tinh_trang_phong = newStatus;
        target.ghi_chu_lock = lockNote;
        target.thoi_gian_lock = lockTime;
      }
      buildFilterChips();
      applyFilters(false);
      if (target) openRoomSheet(target, false);
      showToast(
        isLock
          ? `🔒 Đã LOCK phòng ${code} trên điện thoại!`
          : `📱 Đã lưu trạng thái phòng ${code} trên điện thoại`
      );
      return true;
    }
    try {
      const res = await apiFetch(`/api/rooms/${encodeURIComponent(code)}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tinh_trang_phong: newStatus,
          ghi_chu_lock: lockNote,
          thoi_gian_lock: lockTime
        })
      });
      const json = await res.json();
      if (!res.ok || !json.ok) {
        showToast(json.error || "Không cập nhật được trạng thái");
        return false;
      }
      if (target) {
        target.tinh_trang_phong = newStatus;
        target.ghi_chu_lock = json.ghi_chu_lock || "";
        target.thoi_gian_lock = json.thoi_gian_lock || "";
      }
      buildFilterChips();
      applyFilters(false);
      if (target) openRoomSheet(target, false);
      showToast(
        isLock
          ? `🔒 Đã LOCK phòng ${code} & đồng bộ Excel!`
          : `Đã cập nhật trạng thái phòng ${code}`
      );
      return true;
    } catch (_e) {
      showToast("Không cập nhật được (hãy kiểm tra kết nối máy tính)");
      return false;
    }
  }

  function locateUser() {
    if (!navigator.geolocation) {
      showToast("Trình duyệt không hỗ trợ GPS");
      return;
    }
    showToast("Đang lấy vị trí GPS của bạn...");
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude, accuracy } = pos.coords;
        STATE.userLoc = { lat: latitude, lon: longitude };
        STATE.sortByNearest = true;
        el("sortNearBtn").classList.remove("hidden");
        el("sortNearBtn").classList.add("active");
        el("locateBtn").classList.add("active");

        if (map) {
          if (userMarker) map.removeLayer(userMarker);
          if (userCircle) map.removeLayer(userCircle);
          userCircle = L.circle([latitude, longitude], {
            radius: Math.min(accuracy || 50, 200),
            color: "#1a73e8",
            fillColor: "#3b82f6",
            fillOpacity: 0.14,
            weight: 1
          }).addTo(map);
          userMarker = L.marker([latitude, longitude], {
            icon: L.divIcon({
              className: "",
              html: '<div class="user-gps-dot"></div>',
              iconSize: [18, 18],
              iconAnchor: [9, 9]
            })
          }).addTo(map);
          map.setView([latitude, longitude], 15, { animate: true });
        }

        applyFilters(false);
        if (STATE.selectedCode) {
          const cur = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
          if (cur) openRoomSheet(cur, false);
        }
        showToast("📍 Đã cập nhật khoảng cách tới các phòng!");
      },
      () => {
        showToast("Không bật được GPS (trên iPhone cần mở bằng link HTTPS hoặc cho phép Vị trí)");
      },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  }

  async function copyText(text, successMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      showToast(successMsg);
    } catch (_e) {
      showToast("Không tự copy được, hãy chạm giữ để copy");
    }
  }

  function buildTenantSummary(room) {
    const lines = [
      `🏠 Phòng ${room.ma_phong} — ${room.ten_duong || room.quan}`,
      `💰 Giá thuê: ${room.gia_hien_thi}`
    ];
    if (room.dien_tich) lines.push(`📐 Diện tích: ${room.dien_tich}`);
    const f = room.fees || {};
    const feeParts = [
      f.dien ? `Điện ${f.dien}` : "",
      f.nuoc ? `Nước ${f.nuoc}` : "",
      f.xe ? `Xe ${f.xe}` : "",
      f.khac || ""
    ].filter(Boolean);
    if (feeParts.length) lines.push(`🧾 Phí: ${feeParts.join(" | ")}`);
    (room.tien_ich_list || []).slice(0, 6).forEach((it) => lines.push(`- ${it}`));
    const saleContact = room.lien_he_sale || "";
    if (saleContact) lines.push(`☎️ Liên hệ xem phòng: ${saleContact}`);
    return lines.join("\n");
  }

  function openLightbox(photos, startIdx) {
    STATE.lightboxPhotos = photos;
    STATE.lightboxIndex = startIdx;
    updateLightboxView();
    el("lightbox").classList.remove("hidden");
  }

  function updateLightboxView() {
    const total = STATE.lightboxPhotos.length;
    if (!total) return;
    const idx = ((STATE.lightboxIndex % total) + total) % total;
    STATE.lightboxIndex = idx;
    el("lightboxImg").src = photoSrc(STATE.lightboxPhotos[idx]);
    el("lightboxCounter").textContent = `${idx + 1} / ${total}`;
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function bindEvents() {
    const searchInput = el("searchInput");
    const clearBtn = el("clearSearchBtn");
    searchInput.addEventListener("input", () => {
      STATE.searchText = searchInput.value.trim();
      clearBtn.classList.toggle("hidden", !STATE.searchText);
      applyFilters(false);
    });
    clearBtn.addEventListener("click", () => {
      searchInput.value = "";
      STATE.searchText = "";
      clearBtn.classList.add("hidden");
      applyFilters(false);
    });

    el("locateBtn").addEventListener("click", locateUser);
    el("listBtn").addEventListener("click", () => {
      el("roomSheet").classList.add("hidden");
      el("listDrawer").classList.toggle("hidden");
    });
    el("closeDrawerBtn").addEventListener("click", () => el("listDrawer").classList.add("hidden"));
    el("layerBtn").addEventListener("click", toggleMapLayer);
    el("zoomInBtn").addEventListener("click", () => { if (map) map.zoomIn(); });
    el("zoomOutBtn").addEventListener("click", () => { if (map) map.zoomOut(); });
    el("refreshBtn").addEventListener("click", () => {
      showToast("Đang đồng bộ kho phòng...");
      if (!STATE.isStandalone && !STATE.isFileProtocol && "serviceWorker" in navigator) {
        navigator.serviceWorker.getRegistration().then((reg) => {
          if (reg) reg.update().catch(() => {});
        }).catch(() => {});
      }
      loadData(false, { manualRefresh: true });
    });

    el("sortNearBtn").addEventListener("click", () => {
      STATE.sortByNearest = !STATE.sortByNearest;
      el("sortNearBtn").classList.toggle("active", STATE.sortByNearest);
      applyFilters(false);
    });

    el("closeSheetBtn").addEventListener("click", closeRoomSheet);

    let touchStartY = 0;
    const handleArea = el("sheetHandleArea");
    handleArea.addEventListener("touchstart", (e) => {
      touchStartY = e.touches[0].clientY;
    }, { passive: true });
    handleArea.addEventListener("touchend", (e) => {
      const dy = e.changedTouches[0].clientY - touchStartY;
      if (dy > 48) closeRoomSheet();
    }, { passive: true });

    el("copyAddrBtn").addEventListener("click", () => {
      const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
      if (room) copyText(room.dia_chi_goc, "📋 Đã copy địa chỉ chính xác!");
    });

    el("editAddrBtn").addEventListener("click", async () => {
      const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
      if (!room || STATE.isStandalone || STATE.usingSnapshot) return;
      const typed = window.prompt(
        `Nhập địa chỉ chính xác (số nhà, tên đường, quận) cho phòng ${room.ma_phong}:`,
        room.dia_chi_goc || ""
      );
      if (!typed || !typed.trim()) return;
      showToast("Đang định vị lại địa chỉ mới...");
      try {
        const res = await apiFetch(`/api/rooms/${encodeURIComponent(room.ma_phong)}/address`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dia_chi_goc: typed.trim() })
        });
        const json = await res.json();
        if (!res.ok || !json.ok) {
          showToast(json.error || "Không cập nhật được địa chỉ");
          return;
        }
        room.dia_chi_goc = json.dia_chi_goc;
        room.lat = json.lat;
        room.lon = json.lon;
        room.geo_precision = json.geo_precision || "street";
        applyFilters(false);
        openRoomSheet(room, true);
        if (map) map.setView([room.lat, room.lon], 16, { animate: true });
        showToast(`✅ Đã định vị & lưu địa chỉ mới cho ${room.ma_phong}!`);
      } catch (_e) {
        showToast("Lỗi kết nối máy chủ khi lưu địa chỉ");
      }
    });

    el("copyShareBtn").addEventListener("click", () => {
      const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
      if (room) copyText(buildTenantSummary(room), "📤 Đã copy tóm tắt gửi khách (đã ẩn số nhà)!");
    });

    const editLandlordBtn = el("editLandlordBtn");
    if (editLandlordBtn) {
      editLandlordBtn.addEventListener("click", async () => {
        const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
        if (!room || STATE.isStandalone || STATE.usingSnapshot) return;
        const typed = window.prompt(
          `Nhập SĐT & tên Chủ nhà / Quản lý cho phòng ${room.ma_phong} (vd: 0909.123.456 (Chị Lan)):`,
          room.lien_he_chu_nha || ""
        );
        if (typed === null) return;
        if (STATE.isCloudMode) {
          const clean = typed.trim();
          saveMobileEdit(room.ma_phong, { lien_he_chu_nha: clean });
          room.lien_he_chu_nha = clean;
          room.lien_he = clean;
          openRoomSheet(room, false);
          showToast(`📱 Đã lưu SĐT chủ nhà cho ${room.ma_phong} trên điện thoại!`);
          return;
        }
        showToast("Đang lưu SĐT chủ nhà...");
        try {
          const res = await apiFetch(`/api/rooms/${encodeURIComponent(room.ma_phong)}/landlord`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ lien_he_chu_nha: typed.trim() })
          });
          const json = await res.json();
          if (!res.ok || !json.ok) {
            showToast(json.error || "Không lưu được SĐT chủ nhà");
            return;
          }
          room.lien_he_chu_nha = json.lien_he_chu_nha || "";
          room.lien_he = room.lien_he_chu_nha;
          openRoomSheet(room, false);
          showToast(`✅ Đã lưu SĐT chủ nhà cho ${room.ma_phong}!`);
        } catch (_e) {
          showToast("Lỗi kết nối máy chủ khi lưu SĐT chủ nhà");
        }
      });
    }

    el("repinBtn").addEventListener("click", () => {
      if (!STATE.selectedCode || STATE.isStandalone || STATE.usingSnapshot) return;
      STATE.editingPinCode = STATE.selectedCode;
      el("pinEditRoomCode").textContent = STATE.selectedCode;
      el("pinEditBanner").classList.remove("hidden");
      el("roomSheet").classList.add("hidden");
      showToast("Chạm vào đúng vị trí con hẻm trên bản đồ để lưu", 3200);
    });

    el("cancelPinEditBtn").addEventListener("click", () => {
      STATE.editingPinCode = null;
      el("pinEditBanner").classList.add("hidden");
    });

    document.querySelectorAll("#statusSwitchRow .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!STATE.selectedCode) return;
        if (btn.dataset.status === "Da_lock") {
          const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
          if (room) openLockRoomModal(room);
          return;
        }
        updateRoomStatus(STATE.selectedCode, btn.dataset.status);
      });
    });

    const openLockBtn = el("openLockModalBtn");
    if (openLockBtn) {
      openLockBtn.addEventListener("click", () => {
        const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
        if (room) openLockRoomModal(room);
      });
    }

    const closeLockBtn = el("closeLockModalBtn");
    if (closeLockBtn) closeLockBtn.addEventListener("click", closeLockRoomModal);
    const cancelLockBtn = el("cancelLockModalBtn");
    if (cancelLockBtn) cancelLockBtn.addEventListener("click", closeLockRoomModal);
    const lockModal = el("lockRoomModal");
    if (lockModal) {
      lockModal.addEventListener("click", (ev) => {
        if (ev.target === lockModal) closeLockRoomModal();
      });
    }

    const lockNoteInput = el("lockNoteInput");
    if (lockNoteInput) {
      lockNoteInput.addEventListener("input", () => {
        const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
        if (room) refreshLockModalPreview(room);
      });
    }

    document.querySelectorAll(".lock-preset-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        if (lockNoteInput) lockNoteInput.value = chip.dataset.note || "";
        const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
        if (room) refreshLockModalPreview(room);
      });
    });

    const confirmLockBtn = el("confirmLockAndCopyBtn");
    if (confirmLockBtn) {
      confirmLockBtn.addEventListener("click", async () => {
        const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
        if (!room) return;
        const note = (el("lockNoteInput") && el("lockNoteInput").value.trim()) || "Đã nhận cọc giữ phòng";
        const ts = formatNowLockTimestamp();
        const msg = buildLockReportText(room, note, ts);
        confirmLockBtn.disabled = true;
        try {
          const ok = await updateRoomStatus(room.ma_phong, "Da_lock", {
            ghi_chu_lock: note,
            thoi_gian_lock: ts
          });
          if (!ok) return;
          closeLockRoomModal();
          await copyText(msg, `🔒 Đã LOCK ${room.ma_phong} & Copy tin Báo Lock! Dán gửi Zalo ngay.`);
        } finally {
          confirmLockBtn.disabled = false;
        }
      });
    }

    const shareLockZaloBtn = el("shareLockZaloBtn");
    if (shareLockZaloBtn) {
      shareLockZaloBtn.addEventListener("click", async () => {
        const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
        if (!room) return;
        const note = (el("lockNoteInput") && el("lockNoteInput").value.trim()) || "Đã nhận cọc giữ phòng";
        const ts = formatNowLockTimestamp();
        const msg = buildLockReportText(room, note, ts);
        shareLockZaloBtn.disabled = true;
        try {
          const ok = await updateRoomStatus(room.ma_phong, "Da_lock", {
            ghi_chu_lock: note,
            thoi_gian_lock: ts
          });
          if (!ok) return;
          closeLockRoomModal();
          if (navigator.share) {
            try {
              await navigator.share({ title: `Báo Lock ${room.ma_phong}`, text: msg });
              showToast(`🔒 Đã LOCK & chia sẻ tin Báo Lock ${room.ma_phong}!`);
              return;
            } catch (_shareErr) {}
          }
          await copyText(msg, `🔒 Đã LOCK ${room.ma_phong} & Copy tin Báo Lock! Dán gửi Zalo ngay.`);
        } finally {
          shareLockZaloBtn.disabled = false;
        }
      });
    }

    const copyLockAgainBtn = el("copyLockMsgAgainBtn");
    if (copyLockAgainBtn) {
      copyLockAgainBtn.addEventListener("click", () => {
        const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
        if (room) copyText(buildLockReportText(room), `📋 Đã copy tin Báo Lock phòng ${room.ma_phong}!`);
      });
    }

    const unlockRoomBtn = el("unlockRoomBtn");
    if (unlockRoomBtn) {
      unlockRoomBtn.addEventListener("click", async () => {
        const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
        if (!room) return;
        const ok = await updateRoomStatus(room.ma_phong, "Con_phong");
        if (ok) showToast(`🔓 Đã mở khóa phòng ${room.ma_phong} về Còn trống!`);
      });
    }

    const delRoomMapBtn = el("deleteRoomMapBtn");
    if (delRoomMapBtn) {
      delRoomMapBtn.addEventListener("click", async () => {
        const room = STATE.rooms.find((r) => r.ma_phong === STATE.selectedCode);
        if (!room || STATE.isStandalone || STATE.usingSnapshot || STATE.isCloudMode) return;
        const okConfirm = window.confirm(
          `Xóa vĩnh viễn phòng ${room.ma_phong} (${room.dia_chi_goc || room.ten_duong || ""}) khỏi file Excel & Bản đồ?`
        );
        if (!okConfirm) return;
        delRoomMapBtn.disabled = true;
        try {
          const res = await apiFetch(`/api/rooms/${encodeURIComponent(room.ma_phong)}/delete`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ delete_media: true })
          });
          const json = await res.json();
          if (!res.ok || !json.ok) {
            showToast(json.error || "Không xóa được phòng.");
            return;
          }
          closeRoomSheet();
          await loadData(false);
          showToast(`🗑️ Đã xóa phòng ${room.ma_phong} khỏi Kho & Bản đồ!`);
        } catch (_err) {
          showToast("Lỗi kết nối máy chủ khi xóa phòng");
        } finally {
          delRoomMapBtn.disabled = false;
        }
      });
    }

    el("lightboxClose").addEventListener("click", () => el("lightbox").classList.add("hidden"));
    el("lightboxPrev").addEventListener("click", () => {
      STATE.lightboxIndex -= 1;
      updateLightboxView();
    });
    el("lightboxNext").addEventListener("click", () => {
      STATE.lightboxIndex += 1;
      updateLightboxView();
    });

    el("pinForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const val = el("pinInput").value.trim();
      if (!val) {
        el("pinError").classList.remove("hidden");
        return;
      }
      STATE.pin = val;
      STATE.pinAttempted = true;
      safeStorageSet(sessionStorage, "sale_map_pin", val);
      if (STATE.isCloudMode) {
        await loadData(true);
        return;
      }
      const authRes = await apiFetch("/api/auth_check");
      const authJson = await authRes.json();
      if (authJson.authorized) {
        safeStorageSet(localStorage, PIN_STORAGE_KEY, val);
        el("pinError").classList.add("hidden");
        el("pinOverlay").classList.add("hidden");
        await loadData(true);
      } else {
        el("pinError").classList.remove("hidden");
      }
    });

    const lockPinBtn = el("lockPinBtn");
    if (lockPinBtn) {
      lockPinBtn.addEventListener("click", () => {
        STATE.pin = "";
        STATE.pinAttempted = false;
        safeStorageSet(localStorage, PIN_STORAGE_KEY, "");
        safeStorageSet(sessionStorage, "sale_map_pin", "");
        el("listDrawer").classList.add("hidden");
        el("pinInput").value = "";
        el("pinError").classList.add("hidden");
        el("pinOverlay").classList.remove("hidden");
        el("pinInput").focus();
      });
    }

    const switchBtn = el("switchSourceBtn");
    const pinSwitchBtn = el("pinSwitchSourceBtn");
    if (switchBtn) {
      switchBtn.addEventListener("click", () => {
        el("listDrawer").classList.add("hidden");
        showConnectOverlay("");
      });
    }
    if (pinSwitchBtn) {
      pinSwitchBtn.addEventListener("click", () => {
        showConnectOverlay("");
      });
    }

    const importBtn = el("importPackBtn");
    const importInput = el("importPackInput");
    if (importBtn && importInput) {
      importBtn.addEventListener("click", () => importInput.click());
      importInput.addEventListener("change", () => {
        const file = importInput.files && importInput.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async () => {
          try {
            const parsed = JSON.parse(String(reader.result || "{}"));
            await importSaleroomPackObject(parsed, file.name);
            showToast(`✅ Đã nạp ${parsed.room_count || 0} phòng từ '${file.name}'!`, 3000);
          } catch (err) {
            showConnectOverlay(String(err && err.message ? err.message : "File không hợp lệ"));
          } finally {
            importInput.value = "";
          }
        };
        reader.readAsText(file, "utf-8");
      });
    }

    const syncPcBtn = el("syncFromPcBtn");
    if (syncPcBtn) {
      syncPcBtn.addEventListener("click", async () => {
        const raw = el("syncServerInput").value.trim();
        syncPcBtn.disabled = true;
        syncPcBtn.textContent = "⏳ Đang đồng bộ...";
        try {
          await syncFromPcUrl(raw);
        } catch (err) {
          showConnectOverlay(String(err && err.message ? err.message : "Không đồng bộ được từ PC."));
        } finally {
          syncPcBtn.disabled = false;
          syncPcBtn.textContent = "🔗 Đồng bộ từ Máy tính";
        }
      });
    }

    const connectCloudBtn = el("connectCloudBtn");
    if (connectCloudBtn) {
      connectCloudBtn.addEventListener("click", async () => {
        const wid = el("workspaceIdInput").value.trim().toLowerCase();
        const pin = el("connectPinInput").value.trim();
        if (!wid) {
          showConnectOverlay("Vui lòng nhập Mã Kho Cloud (vd: kho-a1b2c3).");
          return;
        }
        STATE.workspaceId = wid;
        STATE.preferCloudWorkspace = true;
        safeStorageSet(localStorage, WORKSPACE_STORAGE_KEY, wid);
        safeStorageSet(localStorage, LAST_CLOUD_WORKSPACE_KEY, wid);
        if (pin) {
          STATE.pin = pin;
          STATE.pinAttempted = true;
          safeStorageSet(sessionStorage, "sale_map_pin", pin);
        }
        await loadData(true);
      });
    }

    const cancelConnectBtn = el("cancelConnectBtn");
    if (cancelConnectBtn) {
      cancelConnectBtn.addEventListener("click", () => {
        el("connectOverlay").classList.add("hidden");
      });
    }

    const installBtn = el("installAppBtn");
    const dismissInstallBtn = el("dismissInstallBtn");
    const closeIosModalBtn = el("closeIosInstallBtn");
    if (installBtn) {
      installBtn.addEventListener("click", async () => {
        if (deferredInstallPrompt) {
          deferredInstallPrompt.prompt();
          try {
            const choice = await deferredInstallPrompt.userChoice;
            if (choice && choice.outcome === "accepted") {
              el("installAppBanner").classList.add("hidden");
            }
          } catch (_e) {}
          deferredInstallPrompt = null;
        } else {
          el("iosInstallModal").classList.remove("hidden");
        }
      });
    }
    if (dismissInstallBtn) {
      dismissInstallBtn.addEventListener("click", () => {
        el("installAppBanner").classList.add("hidden");
        safeStorageSet(localStorage, INSTALL_DISMISS_KEY, "1");
      });
    }
    if (closeIosModalBtn) {
      closeIosModalBtn.addEventListener("click", () => {
        el("iosInstallModal").classList.add("hidden");
      });
    }
  }

  /* ==================== CHATBOX AI GEMINI 24/24 ==================== */
  const AI_STARTER_PROMPTS = [
    "Tài chính 4tr5 ở Tân Bình có phòng nào thoáng?",
    "Tìm phòng 1PN tách bếp hoặc có gác lửng",
    "Phòng dưới 4tr còn trống ở khu vực nào?",
    "Có phòng nào có thang máy gần sân bay không?"
  ];

  function updateAiModeBadge() {
    const badge = el("aiModeBadge");
    if (!badge) return;
    if (STATE.chatApiUrl) {
      badge.textContent = "24/24 Cloud";
      badge.className = "ai-mode-badge";
    } else if (!STATE.isCloudMode && !STATE.isStandalone && !STATE.usingSnapshot) {
      badge.textContent = "PC Gemini";
      badge.className = "ai-mode-badge is-local";
    } else {
      badge.textContent = "⚡ Lọc thông minh";
      badge.className = "ai-mode-badge is-local";
    }
  }

  function applyAiMapFilter(codes) {
    const clean = (Array.isArray(codes) ? codes : []).map((c) => String(c || "").trim()).filter(Boolean);
    if (!clean.length) return;
    STATE.onlyAvailable = false;
    STATE.districtFilter = "";
    STATE.priceFilter = "";
    STATE.tagFilter = "";
    STATE.aiFilteredCodes = new Set(clean);
    const bar = el("aiMapFilterBar");
    const txt = el("aiMapFilterText");
    if (bar && txt) {
      txt.textContent = `Đang hiện ${STATE.aiFilteredCodes.size} phòng AI gợi ý trên bản đồ`;
      bar.classList.remove("hidden");
    }
    buildFilterChips();
    applyFilters(true);
    showToast(`📍 Đã lọc ${STATE.aiFilteredCodes.size} phòng AI gợi ý lên bản đồ`);
  }

  function clearAiMapFilter() {
    STATE.aiFilteredCodes = null;
    const bar = el("aiMapFilterBar");
    if (bar) bar.classList.add("hidden");
    buildFilterChips();
    applyFilters(true);
  }

  function appendAiWelcome() {
    const box = el("aiChatMessages");
    if (!box) return;
    box.innerHTML = "";
    const row = document.createElement("div");
    row.className = "ai-msg-row is-bot";

    const bubble = document.createElement("div");
    bubble.className = "ai-bubble";
    bubble.textContent =
      "Chào bạn! Mình là Trợ lý AI Kho Phòng của nhóm.\nBạn cứ nhắn tài chính, khu vực và yêu cầu phòng (vd: \"tài chính 4tr5 ở Tân Bình, cần cửa sổ thoáng\"), mình sẽ lọc ra các phòng khớp nhất kèm nút xem vị trí ngay.";
    row.appendChild(bubble);

    const starters = document.createElement("div");
    starters.className = "ai-starter-chips";
    AI_STARTER_PROMPTS.forEach((p) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ai-prompt-chip";
      btn.textContent = p;
      btn.addEventListener("click", () => {
        sendAiChatMessage(p);
      });
      starters.appendChild(btn);
    });
    row.appendChild(starters);
    box.appendChild(row);
  }

  function appendUserBubble(text) {
    const box = el("aiChatMessages");
    if (!box) return;
    const row = document.createElement("div");
    row.className = "ai-msg-row is-user";
    const bubble = document.createElement("div");
    bubble.className = "ai-bubble";
    bubble.textContent = text;
    row.appendChild(bubble);
    box.appendChild(row);
    box.scrollTop = box.scrollHeight;
  }

  function appendTypingRow() {
    const box = el("aiChatMessages");
    if (!box) return null;
    const row = document.createElement("div");
    row.className = "ai-msg-row is-bot";
    row.innerHTML = `<div class="ai-bubble ai-typing"><span></span><span></span><span></span></div>`;
    box.appendChild(row);
    box.scrollTop = box.scrollHeight;
    return row;
  }

  function renderAiMatchedCard(matchItem, totalMatchesInTurn) {
    const room = STATE.rooms.find(
      (r) => String(r.ma_phong || "").toLowerCase() === String(matchItem.ma_phong || "").toLowerCase()
    );
    if (!room) return null;

    const meta = statusMeta(room.tinh_trang_phong);
    const thumb = room.photo_urls && room.photo_urls[0] ? photoSrc(room.photo_urls[0]) : "";
    const badgeTxt = String(matchItem.match_badge || "Phù hợp");
    const isOver = /nhỉnh/i.test(badgeTxt);

    const card = document.createElement("div");
    card.className = "ai-room-card";

    card.innerHTML = `
      <div class="ai-room-top">
        ${
          thumb
            ? `<img class="ai-room-thumb" src="${escapeHtml(thumb)}" alt="${escapeHtml(room.ma_phong)}" loading="lazy" />`
            : `<div class="ai-room-thumb ai-room-thumb-empty">${escapeHtml(room.ma_phong)}</div>`
        }
        <div class="ai-room-meta">
          <div class="ai-room-badges">
            <span class="room-code-badge">${escapeHtml(room.ma_phong)}</span>
            <span class="status-pill ${escapeHtml(meta.pillCls)}">${escapeHtml(meta.label)}</span>
            <span class="ai-match-badge${isOver ? " is-over" : ""}">${escapeHtml(badgeTxt)}</span>
          </div>
          <div class="ai-room-price">${escapeHtml(room.gia_hien_thi || "Liên hệ báo giá")}</div>
          <div class="ai-room-addr">${escapeHtml(room.dia_chi_goc || room.ten_duong || "")}</div>
        </div>
      </div>
      ${matchItem.reason ? `<div class="ai-room-reason">✨ ${escapeHtml(matchItem.reason)}</div>` : ""}
      <div class="ai-room-actions">
        <button type="button" class="ai-act-primary" data-act="view">📍 Xem trên bản đồ</button>
        <a class="ai-act-sec" href="${escapeHtml(room.google_maps_url || "#")}" target="_blank" rel="noopener noreferrer">🧭 Đường đi</a>
        <button type="button" class="ai-act-sec" data-act="copy">📤 Copy</button>
      </div>
    `;

    card.querySelector('[data-act="view"]').addEventListener("click", () => {
      STATE.aiLastMatchedCount = totalMatchesInTurn || 1;
      openRoomSheet(room, true);
      if (map) map.setView([room.lat, room.lon], 16, { animate: true });
      if (window.innerWidth < 768) {
        el("aiChatPanel").classList.add("hidden");
        const minBar = el("aiMinimizedBar");
        if (minBar) {
          minBar.textContent = `🤖 Xem lại gợi ý AI (${STATE.aiLastMatchedCount} phòng)`;
          minBar.classList.remove("hidden");
        }
      }
    });

    card.querySelector('[data-act="copy"]').addEventListener("click", () => {
      copyText(buildTenantSummary(room), `📤 Đã copy thông tin phòng ${room.ma_phong} gửi khách!`);
    });

    return card;
  }

  function renderAiBotResult(data) {
    const box = el("aiChatMessages");
    if (!box) return;
    const row = document.createElement("div");
    const isOffTopic = data && data.in_scope === false;
    row.className = "ai-msg-row is-bot" + (isOffTopic ? " is-offtopic" : "");

    const bubble = document.createElement("div");
    bubble.className = "ai-bubble";
    bubble.textContent = String((data && (data.reply || data.error)) || "Không nhận được phản hồi.");
    row.appendChild(bubble);

    const rawMatches = Array.isArray(data && data.matched_rooms) ? data.matched_rooms : [];
    const cards = rawMatches
      .map((m) => renderAiMatchedCard(m, rawMatches.length))
      .filter(Boolean);

    if (cards.length > 0) {
      const matchedCodes = rawMatches.map((m) => m.ma_phong).filter(Boolean);
      const filterBtn = document.createElement("button");
      filterBtn.type = "button";
      filterBtn.className = "ai-filter-map-btn";
      filterBtn.textContent = `📍 Lọc ${cards.length} phòng này trên bản đồ`;
      filterBtn.addEventListener("click", () => {
        applyAiMapFilter(matchedCodes);
        if (window.innerWidth < 768) {
          STATE.aiLastMatchedCount = cards.length;
          el("aiChatPanel").classList.add("hidden");
          const minBar = el("aiMinimizedBar");
          if (minBar) {
            minBar.textContent = `🤖 Xem lại gợi ý AI (${cards.length} phòng)`;
            minBar.classList.remove("hidden");
          }
        }
      });
      row.appendChild(filterBtn);

      const stack = document.createElement("div");
      stack.className = "ai-cards-stack";
      cards.forEach((c) => stack.appendChild(c));
      row.appendChild(stack);
    }

    const followups = Array.isArray(data && data.suggested_followups) ? data.suggested_followups : [];
    if (followups.length > 0) {
      const chipsWrap = document.createElement("div");
      chipsWrap.className = "ai-starter-chips";
      followups.forEach((fq) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ai-prompt-chip";
        btn.textContent = fq;
        btn.addEventListener("click", () => sendAiChatMessage(fq));
        chipsWrap.appendChild(btn);
      });
      row.appendChild(chipsWrap);
    }

    box.appendChild(row);
    box.scrollTop = box.scrollHeight;
  }

  function compactRoomsForChatRequest() {
    return STATE.rooms.slice(0, 120).map((r) => ({
      ma_phong: r.ma_phong,
      tinh_trang_phong: r.tinh_trang_phong,
      quan: r.quan,
      ten_duong: r.ten_duong,
      dia_chi_goc: r.dia_chi_goc,
      gia_vnd: r.gia_vnd,
      gia_hien_thi: r.gia_hien_thi,
      dien_tich: r.dien_tich,
      fees: r.fees || {},
      tien_ich_list: Array.isArray(r.tien_ich_list) ? r.tien_ich_list.slice(0, 10) : [],
      quick_tags: Array.isArray(r.quick_tags) ? r.quick_tags : [],
      lien_he_chu_nha: r.lien_he_chu_nha || ""
    }));
  }

  function _normChatText(s) {
    return String(s || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/đ/g, "d")
      .replace(/[^a-z0-9\s.,]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function _parseVnBudgetMatches(normQ) {
    const vals = [];
    // Khớp 4tr5, 4.5tr, 4,5 trieu, 5tr, 4500k
    const re = /(\d+(?:[.,]\d+)?)\s*(?:tr(?:ieu)?|cu|m)\s*(\d{1,2})?|(\d{3,5})\s*k\b/g;
    let m;
    while ((m = re.exec(normQ)) !== null) {
      if (m[3]) {
        const v = Number(m[3]) * 1000;
        if (v >= 500000 && v <= 50000000) vals.push(v);
      } else if (m[1]) {
        const major = Number(String(m[1]).replace(",", "."));
        const tail = m[2] ? Number(m[2]) : 0;
        let v = major * 1000000;
        if (tail > 0) {
          v += m[2].length === 1 ? tail * 100000 : tail * 10000;
        }
        if (v >= 500000 && v <= 50000000) vals.push(v);
      }
    }
    return vals;
  }

  function localSmartRoomMatch(question, compactRooms) {
    const rooms = Array.isArray(compactRooms) ? compactRooms : [];
    const nq = _normChatText(question);

    const districtCatalog = [
      { key: "tan binh", label: "Tân Bình" },
      { key: "phu nhuan", label: "Phú Nhuận" },
      { key: "tan phu", label: "Tân Phú" },
      { key: "go vap", label: "Gò Vấp" },
      { key: "binh thanh", label: "Bình Thạnh" },
      { key: "binh tan", label: "Bình Tân" },
      { key: "thu duc", label: "Thủ Đức" },
      { key: "quan 1", label: "Quận 1" },
      { key: "quan 3", label: "Quận 3" },
      { key: "quan 4", label: "Quận 4" },
      { key: "quan 5", label: "Quận 5" },
      { key: "quan 6", label: "Quận 6" },
      { key: "quan 7", label: "Quận 7" },
      { key: "quan 8", label: "Quận 8" },
      { key: "quan 10", label: "Quận 10" },
      { key: "quan 11", label: "Quận 11" },
      { key: "quan 12", label: "Quận 12" }
    ];

    const detectedDistricts = districtCatalog.filter((d) => nq.includes(d.key));
    const roomDistrictNorms = new Set(rooms.map((r) => _normChatText(r.quan)).filter(Boolean));
    const hasKnownArea = detectedDistricts.length > 0 || Array.from(roomDistrictNorms).some((d) => d && nq.includes(d));
    const hasRoomCode = rooms.some((r) => r.ma_phong && nq.includes(_normChatText(r.ma_phong)));
    const budgets = _parseVnBudgetMatches(nq);

    const domainKeywords = [
      "phong", "tro", "can ho", "studio", "duplex", "o ghep", "thue", "gia", "tai chinh",
      "ngan sach", "trieu", "khu vuc", "quan", "duong", "phuong", "ban cong", "cua so",
      "may lanh", "may giat", "pet", "thu cung", "cho meo", "tu do", "van tay", "gac",
      "noi that", "con trong", "sap trong", "o lien", "o ngay", "tim", "goi y", "tu van",
      "dien tich", "thang may", "gui xe", "bep", "tu lanh", "giuong", "an ninh", "san bay",
      "chot", "kho"
    ];
    const inScope =
      domainKeywords.some((kw) => nq.includes(kw)) ||
      hasKnownArea ||
      hasRoomCode ||
      budgets.length > 0;

    if (!inScope) {
      return {
        ok: true,
        in_scope: false,
        reply:
          "Mình chỉ hỗ trợ tra cứu và lọc phòng trọ trong Kho Phòng của nhóm thôi ạ. Bạn hãy hỏi về ngân sách, khu vực (quận/đường) hoặc tiện ích phòng cần tìm nhé!",
        matched_rooms: [],
        suggested_followups: [
          "Phòng còn trống dưới 5tr ở Tân Bình",
          "Phòng có ban công hoặc cửa sổ thoáng",
          "Phòng cho nuôi pet hoặc giờ tự do"
        ]
      };
    }

    let minBudget = 0;
    let maxBudget = 0;
    const strictUnder = /\b(duoi|toi da|khong qua|nho hon|<=|<)\b/.test(nq);
    if (budgets.length >= 2) {
      minBudget = Math.min(...budgets);
      maxBudget = Math.max(...budgets);
    } else if (budgets.length === 1) {
      maxBudget = budgets[0];
    }

    const featureRules = [
      { label: "Ban công", patterns: ["ban cong"], roomTerms: ["ban cong", "ban công"] },
      { label: "Cửa sổ thoáng", patterns: ["cua so", "thoang"], roomTerms: ["cua so", "thoang"] },
      { label: "Máy giặt", patterns: ["may giat"], roomTerms: ["may giat"] },
      { label: "Máy lạnh", patterns: ["may lanh", "dieu hoa"], roomTerms: ["may lanh", "dieu hoa"] },
      { label: "Nuôi pet", patterns: ["pet", "thu cung", "nuoi cho", "nuoi meo"], roomTerms: ["pet", "thu cung", "cho meo"] },
      { label: "Giờ tự do", patterns: ["gio tu do", "tu do", "khong chung chu"], roomTerms: ["tu do", "khong chung chu", "van tay"] },
      { label: "Có gác", patterns: ["gac", "duplex"], roomTerms: ["gac", "duplex"] },
      { label: "Thang máy", patterns: ["thang may"], roomTerms: ["thang may"] },
      { label: "Bếp / Tủ lạnh", patterns: ["bep", "tu lanh", "full noi that"], roomTerms: ["bep", "tu lanh", "noi that"] },
      { label: "Studio / 1PN", patterns: ["studio", "1pn", "tach bep"], roomTerms: ["studio", "1pn", "tach bep"] }
    ];
    const requestedFeatures = featureRules.filter((f) => f.patterns.some((p) => nq.includes(p)));
    const wantAvailableOnly = /\b(con trong|o lien|o ngay|vao o)\b/.test(nq);
    const wantLocked = /\b(lock|da chot)\b/.test(nq);

    const scored = [];
    for (const r of rooms) {
      const statusNorm = _normChatText(r.tinh_trang_phong || "");
      if (statusNorm.includes("da thue") || statusNorm.includes("het phong")) continue;
      if (!wantLocked && statusNorm.includes("da lock")) continue;
      if (wantAvailableOnly && statusNorm.includes("sap trong")) continue;

      const roomBlob = _normChatText(
        [
          r.ma_phong,
          r.quan,
          r.ten_duong,
          r.dia_chi_goc,
          r.dien_tich,
          ...(Array.isArray(r.tien_ich_list) ? r.tien_ich_list : []),
          ...(Array.isArray(r.quick_tags) ? r.quick_tags : [])
        ].join(" ")
      );

      if (detectedDistricts.length > 0) {
        const distMatch = detectedDistricts.some(
          (d) => _normChatText(r.quan).includes(d.key) || roomBlob.includes(d.key)
        );
        if (!distMatch) continue;
      }

      const price = Number(r.gia_vnd || 0);
      let isSlightlyOver = false;
      if (maxBudget > 0 && price > 0) {
        if (minBudget > 0 && price < minBudget * 0.85) continue;
        const cap = strictUnder ? maxBudget : maxBudget * 1.1;
        if (price > cap) continue;
        if (price > maxBudget) isSlightlyOver = true;
      }

      let score = statusNorm.includes("sap trong") ? 1 : 3;
      const reasons = [];

      if (r.quan) reasons.push(r.quan);
      if (maxBudget > 0 && price > 0) {
        if (!isSlightlyOver) {
          score += 4;
          reasons.push(`giá ${r.gia_hien_thi || Math.round(price / 100000) / 10 + "tr"} vừa tầm`);
        } else {
          score += 1;
          reasons.push(`giá ${r.gia_hien_thi} (nhỉnh nhẹ)`);
        }
      } else if (r.gia_hien_thi) {
        reasons.push(r.gia_hien_thi);
      }

      let featHits = 0;
      for (const f of requestedFeatures) {
        if (f.roomTerms.some((t) => roomBlob.includes(t))) {
          featHits += 1;
          score += 3;
          reasons.push(f.label);
        }
      }
      if (requestedFeatures.length > 0 && featHits === 0) {
        score -= 1;
      }

      const streetNorm = _normChatText(r.ten_duong);
      if (streetNorm && streetNorm.length >= 4 && nq.includes(streetNorm)) {
        score += 5;
        reasons.push(`trên ${r.ten_duong}`);
      }
      if (hasRoomCode && r.ma_phong && nq.includes(_normChatText(r.ma_phong))) {
        score += 10;
      }

      scored.push({
        room: r,
        score,
        isSlightlyOver,
        reason: reasons.slice(0, 4).join(" • ")
      });
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const pa = Number(a.room.gia_vnd || 99999999);
      const pb = Number(b.room.gia_vnd || 99999999);
      return pa - pb;
    });

    const top = scored.slice(0, 5);
    if (!top.length) {
      const areaTxt = detectedDistricts.map((d) => d.label).join(", ");
      const budgetTxt = maxBudget > 0 ? ` tầm ${(maxBudget / 1000000).toFixed(1).replace(/\.0$/, "")}tr` : "";
      return {
        ok: true,
        in_scope: true,
        reply: `Chưa tìm thấy phòng còn trống khớp${areaTxt ? " ở " + areaTxt : ""}${budgetTxt} trong kho ${rooms.length} phòng hiện tại. Bạn thử nới thêm khoảng 500k hoặc bỏ bớt tiêu chí phụ nhé!`,
        matched_rooms: [],
        suggested_followups: [
          "Xem tất cả phòng còn trống hiện có",
          "Phòng dưới 5tr khu vực Tân Bình",
          "Phòng sắp trống giá tốt"
        ]
      };
    }

    return {
      ok: true,
      in_scope: true,
      reply: `Mình lọc nhanh từ kho ${rooms.length} phòng và chọn ra ${top.length} phòng khớp nhất với yêu cầu của bạn:`,
      matched_rooms: top.map((item) => ({
        ma_phong: item.room.ma_phong,
        match_badge: item.isSlightlyOver ? "Nhỉnh ngân sách" : "Phù hợp",
        reason: item.reason
      })),
      suggested_followups: [
        "Lọc phòng dưới 4tr còn trống",
        "Phòng nào có ban công thoáng?",
        "Tìm thêm ở Phú Nhuận"
      ]
    };
  }

  async function callAiChatBackend(question, compactRooms) {
    const bodyObj = {
      question,
      rooms: compactRooms,
      history: STATE.aiHistory.slice(-6),
      pin: STATE.pin || ""
    };

    const headers = { "Content-Type": "application/json" };
    if (STATE.pin) headers["X-Map-Pin"] = STATE.pin;

    const useCloudWorker = Boolean(STATE.chatApiUrl);
    if (useCloudWorker) {
      try {
        const res = await apiFetch(
          `${STATE.chatApiUrl}/api/chat`,
          { method: "POST", headers, body: JSON.stringify(bodyObj) },
          35000
        );
        const json = await res.json();
        return json;
      } catch (err) {
        if (!STATE.isCloudMode && !STATE.isStandalone && !STATE.usingSnapshot) {
          // Dự phòng gọi máy chủ local nếu Cloudflare tạm mất kết nối
          const localRes = await apiFetch(
            "/api/ai_chat",
            { method: "POST", headers, body: JSON.stringify(bodyObj) },
            35000
          );
          return await localRes.json();
        }
        return localSmartRoomMatch(question, compactRooms);
      }
    }

    if (!STATE.isCloudMode && !STATE.isStandalone && !STATE.usingSnapshot) {
      const localRes = await apiFetch(
        "/api/ai_chat",
        { method: "POST", headers, body: JSON.stringify(bodyObj) },
        35000
      );
      return await localRes.json();
    }

    return localSmartRoomMatch(question, compactRooms);
  }

  async function sendAiChatMessage(rawText) {
    if (STATE.aiSending) return;
    const question = String(rawText || (el("aiChatInput") && el("aiChatInput").value) || "").trim();
    if (!question) return;

    if (!STATE.rooms.length) {
      showToast("Vui lòng mở khóa PIN hoặc nạp Kho Phòng trước khi hỏi AI");
      return;
    }

    const inputEl = el("aiChatInput");
    const sendBtn = el("aiSendBtn");
    if (inputEl && !rawText) {
      inputEl.value = "";
      inputEl.style.height = "auto";
    }

    appendUserBubble(question);
    const typingEl = appendTypingRow();
    STATE.aiSending = true;
    if (sendBtn) sendBtn.disabled = true;

    try {
      const compactRooms = compactRoomsForChatRequest();
      const resp = await callAiChatBackend(question, compactRooms);
      if (typingEl && typingEl.parentElement) typingEl.parentElement.removeChild(typingEl);

      if (!resp || !resp.ok) {
        if (resp && resp.needs_setup && el("aiConfigBox")) {
          el("aiConfigBox").classList.remove("hidden");
        }
        renderAiBotResult({
          in_scope: true,
          reply: (resp && resp.error) || "Không kết nối được máy chủ AI. Hãy kiểm tra mạng và thử lại.",
          matched_rooms: []
        });
        return;
      }

      STATE.aiHistory.push({ role: "user", text: question });
      STATE.aiHistory.push({ role: "model", text: resp.reply || "" });
      if (STATE.aiHistory.length > 8) STATE.aiHistory = STATE.aiHistory.slice(-8);

      renderAiBotResult(resp);
    } catch (_err) {
      if (typingEl && typingEl.parentElement) typingEl.parentElement.removeChild(typingEl);
      renderAiBotResult({
        in_scope: true,
        reply: "Mất kết nối tới máy chủ AI 24/24. Vui lòng kiểm tra 4G/Wi-Fi hoặc Link Cloud Worker trong ⚙️.",
        matched_rooms: []
      });
    } finally {
      STATE.aiSending = false;
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  function openAiChatPanel() {
    el("listDrawer").classList.add("hidden");
    const minBar = el("aiMinimizedBar");
    if (minBar) minBar.classList.add("hidden");
    el("aiChatPanel").classList.remove("hidden");
    const fab = el("aiChatFab");
    if (fab) fab.classList.add("active");
    updateAiModeBadge();
    const epInput = el("aiEndpointInput");
    if (epInput && !epInput.value && STATE.chatApiUrl) {
      epInput.value = STATE.chatApiUrl;
    }
    const msgs = el("aiChatMessages");
    if (msgs && !msgs.children.length) {
      appendAiWelcome();
    }
  }

  function closeAiChatPanel() {
    el("aiChatPanel").classList.add("hidden");
    const fab = el("aiChatFab");
    if (fab) fab.classList.remove("active");
  }

  function initAiChatbox() {
    const fab = el("aiChatFab");
    const closeBtn = el("aiCloseBtn");
    const minBar = el("aiMinimizedBar");
    const resetBtn = el("aiResetBtn");
    const configBtn = el("aiConfigBtn");
    const saveEpBtn = el("aiSaveEndpointBtn");
    const epInput = el("aiEndpointInput");
    const clearFilterBtn = el("aiClearMapFilterBtn");
    const form = el("aiChatForm");
    const input = el("aiChatInput");

    updateAiModeBadge();
    if (epInput && STATE.chatApiUrl) epInput.value = STATE.chatApiUrl;

    if (fab) {
      fab.addEventListener("click", () => {
        const isHidden = el("aiChatPanel").classList.contains("hidden");
        if (isHidden) openAiChatPanel();
        else closeAiChatPanel();
      });
    }
    if (closeBtn) closeBtn.addEventListener("click", closeAiChatPanel);
    if (minBar) minBar.addEventListener("click", openAiChatPanel);
    if (resetBtn) {
      resetBtn.addEventListener("click", () => {
        STATE.aiHistory = [];
        appendAiWelcome();
        clearAiMapFilter();
      });
    }
    if (configBtn) {
      configBtn.addEventListener("click", () => {
        const box = el("aiConfigBox");
        if (!box) return;
        box.classList.toggle("hidden");
        if (!box.classList.contains("hidden") && epInput) {
          epInput.value = STATE.chatApiUrl || "";
          epInput.focus();
        }
      });
    }
    if (saveEpBtn) {
      saveEpBtn.addEventListener("click", () => {
        const val = String((epInput && epInput.value) || "").trim().replace(/\/+$/, "");
        STATE.chatApiUrl = val;
        safeStorageSet(localStorage, CHAT_API_STORAGE_KEY, val);
        updateAiModeBadge();
        const box = el("aiConfigBox");
        if (box) box.classList.add("hidden");
        showToast(val ? "🟢 Đã lưu Link Chatbox AI 24/24!" : "Đã xóa Link Chatbox AI Cloud");
      });
    }
    if (clearFilterBtn) clearFilterBtn.addEventListener("click", clearAiMapFilter);

    if (form) {
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        sendAiChatMessage();
      });
    }
    if (input) {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          sendAiChatMessage();
        }
      });
      input.addEventListener("input", () => {
        input.style.height = "auto";
        input.style.height = `${Math.min(input.scrollHeight, 92)}px`;
      });
    }
  }

  function initInstallPrompt() {
    const banner = el("installAppBanner");
    if (!banner) return;
    let inIframe = false;
    try {
      inIframe = window.self !== window.top;
    } catch (_e) {
      inIframe = true;
    }
    const isPwaInstalled =
      (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
      window.navigator.standalone === true;

    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      deferredInstallPrompt = e;
      if (!inIframe && !isPwaInstalled && !STATE.isStandalone && !STATE.isFileProtocol) {
        banner.classList.remove("hidden");
      }
    });

    if (
      !inIframe &&
      !isPwaInstalled &&
      !STATE.isStandalone &&
      !STATE.isFileProtocol &&
      safeStorageGet(localStorage, INSTALL_DISMISS_KEY) !== "1"
    ) {
      banner.classList.remove("hidden");
    }
  }

  function registerServiceWorker() {
    if (!STATE.isStandalone && !STATE.isFileProtocol && "serviceWorker" in navigator) {
      const hadController = Boolean(navigator.serviceWorker.controller);
      let refreshing = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!hadController || refreshing) return;
        refreshing = true;
        window.location.reload();
      });
      navigator.serviceWorker.register("./sw.js").then((reg) => {
        reg.update().catch(() => {});
      }).catch(() => {});
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    initMap();
    bindEvents();
    initAiChatbox();
    initInstallPrompt();
    registerServiceWorker();
    loadData(true);

    let lastHiddenAt = 0;
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        lastHiddenAt = Date.now();
        return;
      }
      if (document.visibilityState === "visible" && lastHiddenAt > 0 && Date.now() - lastHiddenAt >= 15000) {
        lastHiddenAt = 0;
        if (!STATE.isStandalone && !STATE.isFileProtocol && "serviceWorker" in navigator) {
          navigator.serviceWorker.getRegistration().then((reg) => {
            if (reg) reg.update().catch(() => {});
          }).catch(() => {});
        }
        loadData(false, { manualRefresh: false });
      }
    });

    window.addEventListener("message", (ev) => {
      if (ev && ev.data && ev.data.type === "salemap_reload") {
        loadData(false);
      }
    });
  });
})();
