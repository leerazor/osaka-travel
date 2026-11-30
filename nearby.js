"use strict";

const nearby = (() => {
  const get = (id) => document.getElementById(id);
  const filters = get("filters");
  const input = get("destination");
  const radiusSelect = get("nearby-radius");
  const results = get("destination-results");
  const message = get("destination-message");
  const picker = get("destination-picker");
  const mapFeedback = get("map-feedback");
  const applyMapPoint = get("apply-map-point");
  const cityCenters = { namba: [34.6667, 135.5014], umeda: [34.7022, 135.4959] };
  const housePattern = /([0-9]+|[一二三四五六七八九十]+)\s*(?:丁目|[-－−ー])\s*(\d+)\s*(?:番地?|[-－−ー])\s*(\d+)\s*号?/;
  const romanHousePattern = /\b(\d{1,2})\s*(?:-?\s*cho(?:u)?me\s*-?\s*|-\s*)(\d{1,4})\s*-\s*(\d{1,4})\b/;
  const japaneseDigits = "〇一二三四五六七八九";
  let destination = null;
  let addressRequest = null;
  let map = null;
  let circle = null;
  let marker = null;
  let pendingPoint = null;
  let mapLabel = null;

  function validPoint(lat, lon) {
    return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
      ? [lat, lon] : null;
  }

  function decimalPoint(text) {
    const raw = text?.trim().match(/^([+-]?\d+(?:\.\d+)?)\s*[,、\s]\s*([+-]?\d+(?:\.\d+)?)$/);
    return raw ? validPoint(Number(raw[1]), Number(raw[2])) : null;
  }

  function parseLocation(text) {
    const coords = decimalPoint(text);
    if (coords) return { point: coords };
    const link = text.match(/https?:\/\/[^\s<>"']+/i);
    if (!link) return {};

    let url;
    try {
      url = new URL(link[0]);
    } catch {
      return { error: "지도 링크를 확인해 주세요." };
    }
    if (url.hostname === "maps.app.goo.gl" || url.hostname === "goo.gl") {
      return { error: "짧은 공유 링크라 좌표를 읽을 수 없어요. Google 지도에서 복사한 좌표를 붙여넣거나 아래 지도에서 찍어주세요." };
    }
    if (!/^(?:(?:www|maps)\.)?google\.(?:com|co\.jp|co\.kr)$/.test(url.hostname)) {
      return { error: "Google 지도 링크 또는 위도·경도 좌표를 입력해 주세요." };
    }

    let path;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return { error: "지도 링크를 확인해 주세요." };
    }
    const pin = path.match(/!3d([+-]?\d+(?:\.\d+)?)!4d([+-]?\d+(?:\.\d+)?)/);
    const point = (pin && validPoint(Number(pin[1]), Number(pin[2]))) ||
      decimalPoint(url.searchParams.get("query")) || decimalPoint(url.searchParams.get("q"));
    if (point) return { point };

    const center = path.match(/@([+-]?\d+(?:\.\d+)?),([+-]?\d+(?:\.\d+)?)/);
    const mapCenter = center && validPoint(Number(center[1]), Number(center[2]));
    if (mapCenter) return { mapCenter };

    return { error: "이 링크에서 위치 좌표를 찾지 못했어요. Google 지도에 표시된 좌표를 복사해 붙여넣어 주세요." };
  }

  function romanKey(text) {
    return text.replace(/[^a-z]/g, "").replace(/ou/g, "o").replace(/([ou])\1/g, "$1").replace(/mb/g, "nb");
  }

  function japaneseAddressFromRoman(text) {
    const plain = text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
      .replace(/[‐‑–—−]/g, "-").replace(/〒?\s*\b\d{3}-\d{4}\b/g, " ");
    const house = plain.match(romanHousePattern);
    const ward = plain.match(/\b([a-z]+)(?:\s*-\s*|\s+)(?:ward|ku)\b/);
    const wardKey = ward && romanKey(ward[1]);
    const townKey = romanKey(plain.replace(romanHousePattern, " ")
      .replace(ward?.[0] || /^$/, " ").replace(/\b(?:oosaka|osaka|japan|city|prefecture|shi|fu)\b/g, " "));
    if (!house || !townKey) return null;

    const matches = [];
    for (const [romanWard, japaneseWard, towns] of osakaAddressDistricts) {
      if (wardKey && romanKey(romanWard) !== wardKey) continue;
      for (const [romanTown, japaneseTown] of towns) {
        if (romanKey(romanTown) === townKey) matches.push(japaneseWard + japaneseTown);
      }
    }
    if (matches.length !== 1) return null;
    return `大阪府大阪市${matches[0]}${house.slice(1).join("-")}`;
  }

  function addressText(text) {
    const clean = text.normalize("NFKC").trim().replace(/^日本[、,\s]*/, "")
      .replace(/^〒\s*\d{3}-\d{4}\s*/, "");
    if (/[a-z]/i.test(clean) && !/\p{Script=Han}/u.test(clean)) return japaneseAddressFromRoman(clean);
    const house = clean.match(housePattern);
    return house ? clean.slice(0, house.index + house[0].length) : clean;
  }

  function houseNumber(text) {
    const house = text.normalize("NFKC").match(housePattern);
    if (!house) return "";
    const chome = house[1];
    const tens = chome.split("十");
    const number = tens.length === 2
      ? (tens[0] ? japaneseDigits.indexOf(tens[0]) : 1) * 10 + japaneseDigits.indexOf(tens[1] || "〇")
      : /^\d+$/.test(chome) ? Number(chome) : japaneseDigits.indexOf(chome);
    return [number, Number(house[2]), Number(house[3])].join("-");
  }

  function venuePoint(restaurant) {
    const id = restaurant.tabelog.match(/\/(\d{8})\/?$/)?.[1];
    return venueCoordinates[id] || null;
  }

  function formatPoint(point) {
    return point.map((coordinate) => coordinate.toFixed(5)).join(", ");
  }

  function distanceTo(point) {
    if (!destination || !point) return null;
    const radians = (n) => n * Math.PI / 180;
    const [lat, lon] = destination.point;
    const deltaLat = radians(point[0] - lat);
    const deltaLon = radians(point[1] - lon);
    const a = Math.sin(deltaLat / 2) ** 2 +
      Math.cos(radians(lat)) * Math.cos(radians(point[0])) * Math.sin(deltaLon / 2) ** 2;
    return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  }

  function showMessage(text = "") {
    message.textContent = text;
    message.hidden = !text;
  }

  function showResults(candidates) {
    results.replaceChildren();
    results.hidden = candidates.length === 0;
    for (const place of candidates) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = place.label + (place.approximate ? " · 지도에서 확인" : "");
      button.addEventListener("click", () => {
        if (place.approximate) {
          openMap(place.point, place.label);
        } else {
          apply(place);
        }
      });
      results.append(button);
    }
  }

  function refreshStatus() {
    const radius = Number(radiusSelect.value);
    const status = get("nearby-status");
    get("nearby-summary").textContent = destination ? `반경 ${radius}m 적용 중` : "100m·200m";
    get("clear-destination").hidden = !destination;
    status.hidden = !destination;
    status.textContent = destination ? `${destination.label} · 직선거리 ${radius}m 이내` : "";
  }

  function apply(place) {
    cancelAddressSearch();
    destination = place;
    input.value = place.input || place.label;
    showMessage();
    showResults([]);
    refreshStatus();
    filters.dispatchEvent(new Event("nearbychange"));
  }

  function cancelAddressSearch() {
    addressRequest?.abort();
    addressRequest = null;
  }

  function clear(notify = true) {
    cancelAddressSearch();
    destination = null;
    input.value = "";
    showMessage();
    showResults([]);
    refreshStatus();
    if (notify) filters.dispatchEvent(new Event("nearbychange"));
  }

  function localPlaces(query) {
    const key = query.normalize("NFKC").replace(/\s+/g, "").toLowerCase();
    const matches = [];
    for (const restaurant of restaurants) {
      const point = venuePoint(restaurant);
      if (!point) continue;
      const names = [restaurant.name, restaurant.japanese, restaurant.english];
      if (names.some((name) => name?.normalize("NFKC").replace(/\s+/g, "").toLowerCase() === key)) {
        matches.push({ point, label: restaurant.name + " · " + restaurant.district, input: query });
      }
    }
    return matches;
  }

  async function searchDestination() {
    cancelAddressSearch();
    showResults([]);
    const query = input.value.trim();
    if (!query) {
      showMessage("오사카 주소나 Google 지도 좌표를 입력해 주세요.");
      input.focus();
      return;
    }

    const parsed = parseLocation(query.normalize("NFKC"));
    if (parsed.point) {
      apply({ point: parsed.point, label: formatPoint(parsed.point), input: query });
      return;
    }
    if (parsed.mapCenter) {
      openMap(parsed.mapCenter, "Google 지도 위치");
      return;
    }
    if (parsed.error) {
      showMessage(parsed.error);
      return;
    }

    const named = localPlaces(query);
    if (named.length === 1) {
      apply(named[0]);
      return;
    }
    if (named.length > 1) {
      showMessage("목적지를 선택해 주세요.");
      showResults(named);
      return;
    }

    const address = addressText(query);
    if (!address) {
      showMessage("영문 주소에서 위치를 찾지 못했어요. 구(Ward)와 동네 이름, 번지를 확인하거나 지도에서 찍어주세요.");
      return;
    }
    const number = houseNumber(address);
    const request = new AbortController();
    addressRequest = request;
    const timeout = setTimeout(() => request.abort(), 10000);
    showMessage("주소를 찾고 있어요.");
    try {
      const url = new URL("https://msearch.gsi.go.jp/address-search/AddressSearch");
      url.searchParams.set("q", address);
      const response = await fetch(url, { signal: request.signal, referrerPolicy: "no-referrer" });
      if (!response.ok) throw new Error("Address search failed");
      const matches = (await response.json()).flatMap(({ geometry, properties }) => {
        const [lon, lat] = geometry?.coordinates || [];
        const point = validPoint(lat, lon);
        const label = properties?.title;
        if (!point || !label || !label.includes("大阪")) return [];
        return [{ point, label, approximate: !number || number !== houseNumber(label) }];
      }).slice(0, 6);
      if (addressRequest !== request) return;
      if (matches.length === 1 && !matches[0].approximate) {
        apply(matches[0]);
        return;
      }
      showMessage(matches.length ? "주소를 선택해 주세요. 번지가 생략된 결과는 지도에서 위치를 확인할 수 있어요."
        : "오사카에서 주소를 찾지 못했어요. 주소를 확인하거나 지도에서 찍어주세요.");
      showResults(matches);
    } catch {
      if (addressRequest === request) showMessage("주소 검색에 연결하지 못했어요. 잠시 후 다시 시도하거나 지도에서 찍어주세요.");
    } finally {
      clearTimeout(timeout);
      if (addressRequest === request) addressRequest = null;
    }
  }

  function pickMapPoint(point) {
    pendingPoint = point;
    const radius = Number(radiusSelect.value);
    if (marker) {
      marker.setLatLng(point);
      circle.setLatLng(point).setRadius(radius);
    } else {
      circle = window.L.circle(point, { radius, color: "#a0382d", weight: 2, fillOpacity: 0.12 }).addTo(map);
      marker = window.L.circleMarker(point, { radius: 7, color: "white", weight: 2, fillColor: "#a0382d", fillOpacity: 1 }).addTo(map);
    }
    mapFeedback.textContent = `${formatPoint(point)} · 반경 ${radius}m`;
    applyMapPoint.disabled = false;
  }

  function resetMapSelection() {
    marker?.remove();
    circle?.remove();
    marker = null;
    circle = null;
    pendingPoint = null;
    applyMapPoint.disabled = true;
  }

  function openMap(center, label) {
    cancelAddressSearch();
    showMessage();
    if (!window.L) {
      showMessage("지도를 불러오지 못했어요. 주소나 Google 지도 좌표로 검색해 주세요.");
      return;
    }
    const area = new FormData(filters).get("area");
    const initial = center || destination?.point || cityCenters[area] || cityCenters.namba;
    mapLabel = label;
    picker.showModal();
    if (!map) {
      map = window.L.map("destination-map", { maxZoom: 20 });
      window.L.tileLayer("https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png", {
        maxNativeZoom: 18,
        maxZoom: 20,
        attribution: '<a href="https://maps.gsi.go.jp/" target="_blank" rel="noopener">国土地理院</a>',
      }).addTo(map);
      map.on("click", ({ latlng }) => {
        mapLabel = null;
        pickMapPoint([latlng.lat, latlng.lng]);
      });
    }
    map.invalidateSize();
    map.setView(initial, 17);
    resetMapSelection();
    mapFeedback.textContent = "지도에서 원하는 지점을 눌러주세요.";
    if (center || destination) pickMapPoint(initial);
  }

  get("find-destination").addEventListener("click", searchDestination);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    searchDestination();
  });
  input.addEventListener("input", () => {
    cancelAddressSearch();
    showResults([]);
    showMessage();
  });
  radiusSelect.addEventListener("change", refreshStatus);
  get("clear-destination").addEventListener("click", () => clear());
  get("open-destination-map").addEventListener("click", () => openMap());
  for (const [area, center] of Object.entries(cityCenters)) {
    get("map-" + area).addEventListener("click", () => {
      map.setView(center, 17);
      resetMapSelection();
      mapLabel = null;
      mapFeedback.textContent = "지도에서 원하는 지점을 눌러주세요.";
    });
  }
  get("select-map-center").addEventListener("click", () => {
    const { lat, lng } = map.getCenter();
    mapLabel = null;
    pickMapPoint([lat, lng]);
  });
  applyMapPoint.addEventListener("click", () => {
    if (!pendingPoint) return;
    picker.close();
    apply({ point: pendingPoint, label: mapLabel || "지도에서 찍은 위치", input: formatPoint(pendingPoint) });
  });
  get("close-destination-map").addEventListener("click", () => picker.close());
  picker.addEventListener("click", (event) => {
    if (event.target === picker) picker.close();
  });

  return {
    clear,
    venuePoint,
    distanceTo,
    get point() { return destination?.point || null; },
    get radius() { return Number(radiusSelect.value); },
  };
})();
