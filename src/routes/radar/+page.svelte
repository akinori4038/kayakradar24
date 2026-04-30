<script lang="ts">
	import { getAuth, signInAnonymously } from 'firebase/auth';
	import 'maplibre-gl/dist/maplibre-gl.css';
	import { browser } from '$app/environment';
	import { onMount } from 'svelte';
	import { db } from '$lib/firebase';
	import { ref, onValue, set, remove } from 'firebase/database';
	import maplibregl from 'maplibre-gl';

	let map: maplibregl.Map;

	let feederOn = $state(false);
	let followMe = $state(true);
	let radarOn = $state(false);

	let wakeLock: any = null;
	let firstFix = true;
	let watchId: number | null = null;
	let lastSendTime = 0;

	let myMarker: maplibregl.Marker;
	let myTrackCoords: [number, number][] = [];
	let myTrackLayerId = 'my-track-layer';
	let myTrackSourceId = 'my-track-source';

	let myLat = $state(0);
	let myLng = $state(0);

	//	let totalDistance = 0; // 累積距離（メートル）
	//	let currentSpeed = 0; // 現在速度（km/h）
	let lastLat: number | null = null;
	let lastLng: number | null = null;
	let lastTimestamp: number | null = null;

	let currentSpeed = $state(0); // km/h
	let totalDistance = $state(0); // m

	let selectedCallsign = $state<string | null>(null);
	let selectedLat = $state(0);
	let selectedLng = $state(0);

	let distanceText = $state('');

	let markers: Record<string, maplibregl.Marker> = {};
	let tracks: Record<string, string> = {};

	let myCallsign = $state('');
	if (browser) {
		myCallsign = localStorage.getItem('callsign') ?? '';
	}

	let uid = '';
	if (browser) {
		const auth = getAuth();

		signInAnonymously(auth)
			.then((result) => {
				uid = result.user.uid;
				console.log('ログイン成功 uid:', uid);
			})
			.catch((err) => {
				console.error('匿名ログイン失敗:', err);
			});
	}

	function saveCallsign(callsign: string) {
		console.log('【saveCallsign 呼び出し】callsign =', callsign, 'uid =', uid);

		if (!uid) {
			console.warn('【saveCallsign 中断】uid が空のため保存しません');
			return;
		}

		set(ref(db, `feeder/${uid}/callsign`), callsign)
			.then(() => {
				console.log('【saveCallsign 完了】Firebase に保存されました:', callsign);
			})
			.catch((err) => {
				console.error('【saveCallsign エラー】保存に失敗:', err);
			});
	}

	const colorMap: Record<string, string> = {};
	const colors = [
		'#ff0000',
		'#00aaff',
		'#00cc44',
		'#ff9900',
		'#cc00ff',
		'#0099cc',
		'#ff66cc',
		'#66ff66'
	];
	function getColor(callsign: string): string {
		if (!colorMap[callsign]) {
			const keys = Object.keys(colorMap).length;
			colorMap[callsign] = colors[keys % colors.length];
		}
		return colorMap[callsign];
	}

	async function enableWakeLock() {
		if (!('wakeLock' in navigator)) return;
		try {
			wakeLock = await (navigator as any).wakeLock.request('screen');
		} catch (err) {
			console.error('WakeLock error:', err);
		}
	}

	function onPositionUpdate(lat: number, lng: number) {
		const now = Date.now();

		if (lastLat !== null && lastLng !== null && lastTimestamp !== null) {
			const dist = calcDistance(lastLat, lastLng, lat, lng);
			const dt = (now - lastTimestamp) / 1000;

			if (dt > 0 && dist < 200) {
				totalDistance += dist;
				currentSpeed = (dist / dt) * 3.6;
			}
		}

		lastLat = lat;
		lastLng = lng;
		lastTimestamp = now;
	}

	// ★ 他ユーザのマーカーと軌跡を消す関数
	function clearOtherMarkers() {
		for (const callsign in markers) {
			if (callsign !== myCallsign) {
				markers[callsign].remove();
				delete markers[callsign];
			}
		}

		for (const callsign in tracks) {
			if (callsign !== myCallsign) {
				const layerId = tracks[callsign];
				const sourceId = `track-src-${callsign}`;
				if (map.getLayer(layerId)) map.removeLayer(layerId);
				if (map.getSource(sourceId)) map.removeSource(sourceId);
				delete tracks[callsign];
			}
		}
	}

	// ★ feeder スイッチ操作 radar
	function toggleRadar(isOn: boolean) {
		console.log('toggleRadar:', isOn);

		radarOn = isOn;

		// レーダーOFF → 他ユーザのマーカーを全部消す
		if (!radarOn) {
			clearOtherMarkers();
		}
	}

	// ★ feeder スイッチ操作 feeder
	function toggleFeeder(isOn: boolean) {
		feederOn = isOn;

		if (feederOn) {
			if (uid && myCallsign) {
				saveCallsign(myCallsign);

				// ★ 位置共有ONフラグを保存
				set(ref(db, `feeder/${uid}/sharing`), true);
			}
		} else {
			if (uid) {
				// ★ 位置共有OFFフラグを保存
				set(ref(db, `feeder/${uid}/sharing`), false);
			}
		}

		enableWakeLock();
	}

	onMount(() => {
		if (!browser) return;

		map = new maplibregl.Map({
			container: 'map',
			style: {
				version: 8,
				sources: {
					osm: {
						type: 'raster',
						tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
						tileSize: 256
					},
					seamap: {
						type: 'raster',
						tiles: ['https://tiles.openseamap.org/seamark/{z}/{x}/{y}.png'],
						tileSize: 256
					}
				},
				layers: [
					{ id: 'osm-layer', type: 'raster', source: 'osm' },
					{ id: 'seamap-layer', type: 'raster', source: 'seamap' }
				]
			},
			center: [139.4835, 35.2989],
			zoom: 10
		});

		// ★ 北固定・回転禁止・チルト禁止
		map.setBearing(0);
		map.setPitch(0);
		map.touchZoomRotate.disableRotation();
		map.on('rotate', () => map.setBearing(0));

		// ★ WakeLock は地図操作でも発動
		map.on('dragstart', enableWakeLock);
		map.on('zoomstart', enableWakeLock);
		map.on('mousedown', enableWakeLock);
		map.on('touchstart', enableWakeLock);

		map.on('load', () => {
			map.resize();
			startOthersRealtime();
		});

		// ★ 自分の位置は常に取得
		watchId = navigator.geolocation.watchPosition(
			(pos) => {
				// ★ 位置を取得する
				const lat = pos.coords.latitude;
				const lng = pos.coords.longitude;
				onPositionUpdate(lat, lng); // ★ ここで速度と距離を計算
				// ★ 自分の現在位置を保存（距離計算に使う）
				myLat = lat;
				myLng = lng;
				// ★ 選択中の船があれば距離を更新
				if (selectedCallsign) {
					const dist = calcDistance(myLat, myLng, selectedLat, selectedLng);
					distanceText = dist < 1000 ? `${Math.round(dist)} m` : `${(dist / 1000).toFixed(2)} km`;
				}
				// ★ 初回だけ地図をセンター＆ズーム
				if (firstFix) {
					map.setCenter([lng, lat]);
					map.setZoom(14);
					firstFix = false;
				}
				// ★ 自分のマーカーを動かす
				updateMyMarker(lat, lng);
				// ★ 追従モードなら地図を追従
				if (followMe) {
					map.setCenter([lng, lat]);
				}
				// ★ 自分の航跡を描く
				myTrackCoords.push([lng, lat]);
				updateMyTrack();
				// ★ 位置共有（アップロード）
				if (feederOn && uid) {
					const now = Date.now();
					if (now - lastSendTime >= 3000) {
						lastSendTime = now;

						set(ref(db, `feeder/${uid}/track/${now}`), {
							lat,
							lng,
							timestamp: now
						});
					}
				}
			},
			(err) => console.error('位置取得エラー', err),
			{ enableHighAccuracy: true }
		);
	});

	function startOthersRealtime() {
		const feederRef = ref(db, 'feeder');

		onValue(feederRef, (snapshot) => {
			const data = snapshot.val() || {};

			// ★ レーダーOFF → 全削除
			if (!radarOn) {
				clearOtherMarkers();
				return;
			}

			// ★ DB に存在しない or sharing=false のユーザを削除
			for (const callsign in markers) {
				const exists = Object.values(
					data as Record<string, { callsign: string; sharing: boolean }>
				).some((v) => v.callsign === callsign && v.sharing);

				if (!exists && callsign !== myCallsign) {
					markers[callsign].remove();
					delete markers[callsign];
				}
			}

			for (const callsign in tracks) {
				const exists = Object.values(
					data as Record<string, { callsign: string; sharing: boolean }>
				).some((v) => v.callsign === callsign && v.sharing);

				if (!exists && callsign !== myCallsign) {
					const layerId = tracks[callsign];
					const sourceId = `track-src-${callsign}`;
					if (map.getLayer(layerId)) map.removeLayer(layerId);
					if (map.getSource(sourceId)) map.removeSource(sourceId);
					delete tracks[callsign];
				}
			}

			// ★ sharing=true のユーザだけ描画
			for (const otherUid in data) {
				if (otherUid === uid) continue;

				const user = data[otherUid];

				if (!user.sharing) continue; // ← ★ ここが重要

				const callsign = user.callsign;
				const track = user.track;
				if (!track) continue;

				const timestamps = Object.keys(track).map(Number).sort();
				const latest = track[timestamps[timestamps.length - 1]];

				updateOtherMarker(callsign, latest.lat, latest.lng);
				updateOtherTrack(callsign, Object.values(track));
			}
		});
	}

	function updateMyMarker(lat: number, lng: number) {
		if (myMarker) {
			myMarker.setLngLat([lng, lat]);
		} else {
			const el = document.createElement('div');
			el.style.width = '20px';
			el.style.height = '20px';
			el.style.borderRadius = '50%';
			el.style.background = '#0000ff';
			el.style.border = '3px solid white';

			myMarker = new maplibregl.Marker({ element: el }).setLngLat([lng, lat]).addTo(map);
		}
	}

	function updateMyTrack() {
		if (map.getLayer(myTrackLayerId)) map.removeLayer(myTrackLayerId);
		if (map.getSource(myTrackSourceId)) map.removeSource(myTrackSourceId);

		map.addSource(myTrackSourceId, {
			type: 'geojson',
			data: {
				type: 'Feature',
				properties: {},
				geometry: {
					type: 'LineString',
					coordinates: myTrackCoords
				}
			}
		});

		map.addLayer({
			id: myTrackLayerId,
			type: 'line',
			source: myTrackSourceId,
			paint: {
				'line-color': '#0000ff',
				'line-width': 3
			}
		});
	}

	function updateOtherMarker(callsign: string, lat: number, lng: number) {
		const color = getColor(callsign);

		// Popup を作成
		const popup = new maplibregl.Popup().setHTML(`<b>${callsign}</b>`);

		// Popup が開いたとき：選択対象を更新
		popup.on('open', () => {
			selectedCallsign = callsign;
			selectedLat = lat;
			selectedLng = lng;

			const dist = calcDistance(myLat, myLng, selectedLat, selectedLng);
			distanceText = dist < 1000 ? `${Math.round(dist)} m` : `${(dist / 1000).toFixed(2)} km`;
		});

		// Popup が閉じたとき：自分が選択中の Popup なら距離を消す
		popup.on('close', () => {
			if (selectedCallsign === callsign) {
				selectedCallsign = null;
				distanceText = '';
			}
		});

		// マーカー更新 or 新規作成
		if (markers[callsign]) {
			markers[callsign].setLngLat([lng, lat]);
		} else {
			const el = document.createElement('div');
			el.style.width = '16px';
			el.style.height = '16px';
			el.style.borderRadius = '50%';
			el.style.background = color;
			el.style.border = '2px solid white';

			markers[callsign] = new maplibregl.Marker({ element: el })
				.setLngLat([lng, lat])
				.setPopup(popup)
				.addTo(map);
		}

		// 選択中の船が動いたら距離を更新
		if (callsign === selectedCallsign) {
			selectedLat = lat;
			selectedLng = lng;

			const dist = calcDistance(myLat, myLng, selectedLat, selectedLng);
			distanceText = dist < 1000 ? `${Math.round(dist)} m` : `${(dist / 1000).toFixed(2)} km`;
		}
	}

	function updateOtherTrack(callsign: string, points: any[]) {
		const color = getColor(callsign);
		const layerId = `track-${callsign}`;
		const sourceId = `track-src-${callsign}`;

		const coords = points.map((p) => [p.lng, p.lat]);

		if (map.getLayer(layerId)) map.removeLayer(layerId);
		if (map.getSource(sourceId)) map.removeSource(sourceId);

		map.addSource(sourceId, {
			type: 'geojson',
			data: {
				type: 'Feature',
				properties: {},
				geometry: {
					type: 'LineString',
					coordinates: coords
				}
			}
		});

		map.addLayer({
			id: layerId,
			type: 'line',
			source: sourceId,
			paint: {
				'line-color': color,
				'line-width': 3
			}
		});

		tracks[callsign] = layerId;
	}

	function calcDistance(lat1: number, lng1: number, lat2: number, lng2: number): number {
		const R = 6371e3; // 地球の半径（メートル）
		const toRad = (x: number) => (x * Math.PI) / 180;

		const φ1 = toRad(lat1);
		const φ2 = toRad(lat2);
		const Δφ = toRad(lat2 - lat1);
		const Δλ = toRad(lng2 - lng1);

		const a = Math.sin(Δφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;

		const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

		return R * c; // 距離（メートル）
	}
</script>

<div class="info-panel">
	<p>速度：{currentSpeed.toFixed(1)} km/h</p>
	<p>距離：{(totalDistance / 1000).toFixed(2)} km</p>
</div>

<div id="ui">
	<label for="callsign">ID:</label>
	<input
		id="callsign"
		bind:value={myCallsign}
		placeholder="ex:fuego_AS"
		maxlength="10"
		size="10"
		onchange={() => localStorage.setItem('callsign', myCallsign)}
		onfocus={enableWakeLock}
	/>
</div>

<div id="distance-ui">
	{#if selectedCallsign}
		<div>
			距離：{distanceText}
		</div>
	{/if}
</div>

<!-- ★ feeder スイッチ（左下） -->
<div id="feeder-ui">
	<label class="switch">
		<input type="checkbox" bind:checked={feederOn} onchange={() => toggleFeeder(feederOn)} />
		<span class="slider"></span>
	</label>
	<span>位置共有</span>
</div>
<!-- ★ レーダー表示スイッチ -->
<div id="radar-ui">
	<label class="switch">
		<input type="checkbox" bind:checked={radarOn} onchange={() => toggleRadar(radarOn)} />
		<span class="slider"></span>
	</label>
	<span>レーダー</span>
</div>
<!-- ★ 追従スイッチ（右下） -->
<div id="follow-ui">
	<label class="switch">
		<input type="checkbox" bind:checked={followMe} />
		<span class="slider"></span>
	</label>
	<span>現在地</span>
</div>

<div id="map"></div>

<style>
	#map {
		position: absolute;
		top: 0;
		left: 0;
		width: 100%;
		height: 100vh;
		z-index: 1;
	}

	#ui {
		position: absolute;
		top: 10px;
		left: 10px;
		z-index: 10;
		background: rgba(255, 255, 255, 0.85);
		padding: 10px;
		border-radius: 8px;
		display: flex;
		gap: 8px;
		align-items: center;
	}

	#distance-ui {
		position: absolute;
		top: 70px;
		right: 10px;
		z-index: 20;
		background: rgba(255, 255, 255, 0.85);
		padding: 5px 7px;
		border-radius: 8px;
		font-size: 18px;
		font-weight: bold;
	}
	/* ★ レーダースイッチ（右上） */
	#radar-ui {
		position: absolute;
		top: 10px;
		right: 10px;
		z-index: 10;
		background: rgba(255, 255, 255, 0.85);
		padding: 7px;
		border-radius: 8px;
		display: flex;
		gap: 8px;
		align-items: center;
	}
	/* ★ 追従スイッチ（右下） */
	#follow-ui {
		position: absolute;
		right: 10px;
		bottom: 10px;
		z-index: 10;
		background: rgba(255, 255, 255, 0.85);
		padding: 7px;
		border-radius: 8px;
		display: flex;
		gap: 8px;
		align-items: center;
	}

	/* ★ feeder スイッチ（左下） */
	#feeder-ui {
		position: absolute;
		left: 10px;
		bottom: 10px;
		z-index: 10;
		background: rgba(255, 255, 255, 0.85);
		padding: 7px;
		border-radius: 8px;
		display: flex;
		gap: 8px;
		align-items: center;
	}

	/* スライドスイッチ */
	.switch {
		position: relative;
		display: inline-block;
		width: 46px;
		height: 24px;
	}
	.switch input {
		opacity: 0;
		width: 0;
		height: 0;
	}
	.slider {
		position: absolute;
		cursor: pointer;
		top: 0;
		left: 0;
		right: 0;
		bottom: 0;
		background-color: #ccc;
		transition: 0.3s;
		border-radius: 24px;
	}
	.slider:before {
		position: absolute;
		content: '';
		height: 18px;
		width: 18px;
		left: 3px;
		bottom: 3px;
		background-color: white;
		transition: 0.3s;
		border-radius: 50%;
	}
	input:checked + .slider {
		background-color: #2196f3;
	}
	input:checked + .slider:before {
		transform: translateX(22px);
	}
	.info-panel {
		position: absolute;
		top: 60px;
		left: 10px;
		background: rgba(0, 0, 0, 0.6);
		color: white;
		padding: 2px 8px;
		border-radius: 6px;
		font-size: 18px;
		z-index: 10;
		pointer-events: none;
	}
	.info-panel p {
		line-height: 1.4; /* 行間を詰める */
		margin: 0; /* 余白を消す */
	}
	:global(.maplibregl-popup-content) {
		font-size: 20px;
		font-weight: bold;
		padding: 12px 16px;
		background: rgba(255, 255, 255, 0.7);
	}
</style>
