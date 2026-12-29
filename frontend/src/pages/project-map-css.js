// Styles for the Project map (project-map.js). They live with the page, scoped to .pmap,
// because nothing else uses them. White panels with dark text, per UI-STYLE.md.
export const CSS = `
html.pmap-on{overflow:hidden}
.pmap{position:fixed;inset:65px 0 0 0;z-index:5;display:flex;background:#dfe7ea;color:#111827;font-size:14px;isolation:isolate}
.pmap.full{z-index:60}
.pmap *{box-sizing:border-box}
.pmap button{cursor:pointer}
.pmap button:focus-visible,.pmap a:focus-visible,.pmap summary:focus-visible,.pmap .pjm-opts label:focus-within,.pjm-pin:focus-visible,.pjm-ring:focus-visible{outline:3px solid #2563eb;outline-offset:2px}
.pjm-load{margin:auto;color:#334155;font-weight:600}
.pjm-panel{width:320px;flex:none;background:#fff;display:none;flex-direction:column;min-height:0;box-shadow:2px 0 14px rgba(15,23,42,.16);z-index:3}
.has-panel .pjm-panel{display:flex}
.pjm-ptop{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid rgba(0,0,0,.08)}
.pjm-ptop .pjm-tabs{flex:1;box-shadow:none}
.pjm-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:4px 14px 20px}
.pjm-body[hidden]{display:none}
.pjm-f0{border:0;margin:0;padding:10px 0;border-bottom:1px solid rgba(0,0,0,.08);min-width:0}
.pjm-f0 legend{font-weight:700;padding:0;float:left;width:100%;margin-bottom:6px}
.pjm-f0 legend+*{clear:both}
.pjm-in{width:100%;font-size:14px;padding:7px 10px;min-height:38px}
.pjm-f{border-bottom:1px solid rgba(0,0,0,.08);padding:2px 0}
.pjm-f summary{font-weight:700;padding:9px 0;cursor:pointer;list-style:none;display:flex;align-items:center;gap:8px}
.pjm-f summary::-webkit-details-marker{display:none}
.pjm-f summary::after{content:"";margin-left:auto;width:8px;height:8px;margin-right:4px;border-right:2px solid #64748b;border-bottom:2px solid #64748b;transform:rotate(45deg) translate(-2px,-2px)}
.pjm-f[open] summary::after{transform:rotate(-135deg) translate(-2px,-2px)}
.pjm-f .on{background:#111827;color:#fff;border-radius:999px;font-size:11px;padding:1px 7px}
.pjm-f[open]{padding-bottom:10px}
.pjm-opts{max-height:250px;overflow-y:auto;margin-top:4px}
.pjm-f0 .pjm-opts{max-height:none;overflow:visible}
.pjm-opts label{display:flex;align-items:center;gap:8px;padding:4px;border-radius:6px;cursor:pointer;min-height:28px}
.pjm-opts label:hover{background:#f1f5f9}
.pjm-opts label.z{color:#64748b}
.pjm-opts span{flex:1;min-width:0;overflow-wrap:anywhere;line-height:1.3}
.pjm-opts em{font-style:normal;color:#64748b;font-variant-numeric:tabular-nums;font-size:13px}
.pjm-opts input,.pjm-lh input{width:16px;height:16px;accent-color:#4f7f61;flex:none}
.pjm-opts i,.pjm-legend i,.pjm-row>i{width:12px;height:12px;border-radius:50%;background:var(--c);flex:none}
.pjm-pre{display:flex;flex-wrap:wrap;gap:6px;margin:2px 0 8px}
.pjm-pre button{border:1px solid rgba(0,0,0,.16);background:#fff;color:#111827;border-radius:999px;padding:4px 11px;font-size:13px;font-weight:600;min-height:30px}
.pjm-pre button:hover{background:#f1f5f9}
.pjm-pre button[aria-pressed=true]{background:#111827;color:#fff;border-color:#111827}
.pjm-two{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:8px}
.pjm-two label{font-size:12.5px;color:#475569;display:grid;gap:3px;min-width:0}
.pjm-two .pjm-in{padding:6px 7px;font-size:13px;min-width:0}
.pjm-h{font-size:12.5px;color:#5b6472;margin:8px 0 0;line-height:1.4}
.pjm-hid{font-size:13px;margin:10px 0;padding:9px 11px;background:#fef9c3;border-radius:8px;color:#713f12}
.pjm-link{background:none;border:0;padding:0;color:#1d4ed8;font-weight:600;font-size:inherit;text-decoration:underline;text-underline-offset:2px}
.pjm-map{position:relative;flex:1;min-width:0}
#pmLeaf{position:absolute;inset:0;background:#dfe7ea;z-index:1}
.pmap .leaflet-container{font:inherit}
.pjm-over{position:absolute;top:12px;left:12px;right:62px;z-index:2;display:flex;flex-wrap:wrap;gap:8px;align-items:center;pointer-events:none}
.pjm-over>*{pointer-events:auto}
.pjm-btns{display:flex;gap:6px}
.has-panel .pjm-btns{display:none}
.pjm-b,.pjm-ib,.pjm-sum,.pjm-chip,.pjm-note,.pjm-legend{background:#fff;color:#111827;border:1px solid rgba(15,23,42,.14);box-shadow:0 1px 5px rgba(15,23,42,.18)}
.pjm-b{display:inline-flex;align-items:center;gap:6px;border-radius:10px;font-weight:700;font-size:14px;padding:0 12px;height:38px}
.pjm-ib{display:inline-grid;place-items:center;width:38px;height:38px;border-radius:10px;flex:none}
.pjm-b:hover,.pjm-ib:hover,.pjm-chip:hover{background:#f1f5f9}
.pjm-ptop .pjm-ib{box-shadow:none;width:34px;height:34px}
.pjm-ib[aria-pressed=true]{background:#111827;color:#fff}
.pjm-sum{border-radius:10px;padding:0 13px;min-height:38px;display:flex;align-items:center;gap:10px;font-variant-numeric:tabular-nums}
.pjm-sum b{font-size:16px;white-space:nowrap}
.pjm-sum span{color:#475569}
.pjm-chips{display:flex;gap:6px;flex-wrap:wrap;min-width:0}
.pjm-chips:empty{display:none}
.pjm-chip{border-radius:999px;font-size:13px;font-weight:600;padding:0 8px 0 12px;min-height:32px;display:inline-flex;align-items:center;gap:5px;max-width:260px}
.pjm-chip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pjm-chip svg{width:13px;height:13px;flex:none;color:#64748b}
.pjm-chip.reset{background:#111827;color:#fff;border-color:#111827;padding:0 13px}
.pjm-chip.reset:hover{background:#334155}
.pjm-tools{position:absolute;top:12px;right:12px;z-index:2;display:grid;gap:8px}
.pjm-legend{position:absolute;left:12px;bottom:12px;z-index:2;border-radius:10px;font-size:13px;max-width:215px}
.pjm-legend summary{padding:7px 12px;font-weight:700;cursor:pointer}
.pjm-legend>div{padding:0 12px 10px}
.pjm-legend>div>div{display:flex;align-items:center;gap:8px;padding:2px 0}
.pjm-legend b{margin-left:auto;font-variant-numeric:tabular-nums}
.pjm-legend i.soft{background:#fff;border:2px dashed #475569}
.pjm-legend>div>.s{margin-top:5px;border-top:1px solid rgba(0,0,0,.08);padding-top:6px}
.pjm-legend p{margin:5px 0 0;font-size:12px;color:#5b6472;line-height:1.35}
.pjm-note{position:absolute;left:50%;transform:translateX(-50%);bottom:26px;z-index:3;border-radius:10px;padding:8px 14px;font-size:13px;font-weight:600;width:max-content;max-width:min(420px,70%)}
.pjm-note[hidden]{display:none}
.pjm-tile{filter:saturate(.45) brightness(1.04) contrast(.94)}
.pjm-pin i{display:block;width:100%;height:100%;border-radius:50%;background:var(--c);border:2px solid #fff;box-shadow:0 0 0 1px rgba(15,23,42,.35),0 1px 4px rgba(15,23,42,.4)}
.pjm-pin i.soft{background:color-mix(in srgb,var(--c) 45%,#fff);border:2px dashed var(--c)}
.pjm-pin,.pjm-ring{border-radius:50%}
.pmap .leaflet-marker-icon{min-width:0!important;min-height:0!important}
.pjm-pin::after{content:"";position:absolute;inset:-7px;border-radius:50%}
.pjm-pin:hover i,.pjm-pin.hi i{transform:scale(1.25);box-shadow:0 0 0 3px #111827}
.pjm-ring span{display:grid;place-items:center;width:100%;height:100%;border-radius:50%;box-shadow:0 1px 6px rgba(15,23,42,.45)}
.pjm-ring b{display:grid;place-items:center;width:calc(100% - 11px);height:calc(100% - 11px);border-radius:50%;background:#fff;color:#111827;font-size:13px;font-weight:800;font-variant-numeric:tabular-nums}
.pjm-sn{text-align:center;font-size:11px;font-weight:600;color:#64748b;white-space:nowrap}
.pmap:not(.near) .pjm-sn.sm{display:none}
.pmap .leaflet-control-zoom,.pmap .pjm-base{border:1px solid rgba(15,23,42,.14);border-radius:10px;overflow:hidden;box-shadow:0 1px 5px rgba(15,23,42,.18);background:#fff}
.pmap .leaflet-control-zoom a{color:#111827;width:36px;height:34px;line-height:34px}
.pjm-base{display:flex}
.pjm-base button{border:0;background:#fff;color:#111827;font-size:13px;font-weight:600;padding:7px 11px}
.pjm-base button[aria-pressed=true]{background:#111827;color:#fff}
.pjm-pop .leaflet-popup-content-wrapper{border-radius:12px;color:#111827}
.pjm-pop .leaflet-popup-content{margin:14px 16px;font-size:13.5px;line-height:1.4}
.pmap .pjm-pop a.leaflet-popup-close-button{width:32px;height:32px;line-height:32px;font-size:20px;color:#475569}
.pjm-card h3{font-size:16px;font-weight:800;margin:7px 0 0;line-height:1.25;color:#111827}
.pjm-card p{margin:2px 0 0}
.pjm-card .cu{color:#475569}
.pjm-card .ad{margin-top:7px;font-weight:650;color:#111827;overflow-wrap:anywhere}
.pjm-card .ad .mut,.pjm-card .ad a{font-weight:400}
.pjm-stg{display:inline-block;background:var(--c);color:#fff;font-size:12px;font-weight:700;border-radius:6px;padding:2px 8px}
.pjm-card dl{display:grid;grid-template-columns:62px minmax(0,1fr);gap:3px 8px;margin:10px 0 0}
.pjm-card dt{color:#64748b}
.pjm-card dd{margin:0;overflow-wrap:anywhere}
.pjm-card .mut{color:#64748b}
.pjm-card .sm{font-size:12px;margin-top:8px}
.pjm-card .w{margin-top:8px;background:#fef9c3;color:#713f12;border-radius:8px;padding:6px 9px;font-size:12.5px}
.pjm-card .ac{display:flex;gap:8px;margin-top:11px}
.pmap .pjm-card .ac a{border:1px solid rgba(0,0,0,.18);border-radius:9px;padding:7px 12px;font-weight:700;color:#111827;text-decoration:none}
.pmap .pjm-card .ac a:hover{background:#f1f5f9}
.pmap .pjm-card .ac a.p{background:#4f7f61;border-color:#4f7f61;color:#fff}
.pmap .pjm-card .ac a.p:hover{background:#3e654e}
.pjm-lh{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;justify-content:space-between;padding:10px 0 0;font-size:13px}
.pjm-lh label{display:flex;gap:6px;align-items:center}
.pjm-lh select{padding:4px 8px;font-size:13px;width:auto}
.pjm-rows{margin:6px -6px 0}
.pjm-row{display:flex;gap:9px;width:100%;text-align:left;align-items:flex-start;background:none;border:0;border-bottom:1px solid rgba(0,0,0,.06);padding:8px 6px;color:#111827;text-decoration:none;content-visibility:auto;contain-intrinsic-size:auto 52px}
.pjm-row:hover{background:#f1f5f9}
.pjm-row>i{margin-top:4px}
.pjm-row .t{flex:1;min-width:0}
.pjm-row b{display:block;font-size:13.5px;line-height:1.3;overflow-wrap:anywhere}
.pjm-row small{color:#5b6472;font-size:12px}
.pjm-row .v{font-weight:700;font-variant-numeric:tabular-nums;font-size:13px}
.pjm-body h4{font-weight:700;margin:18px 0 0}
@media(max-width:1023px){
 .pjm-panel{position:absolute;inset:auto 0 0 0;width:auto;height:min(72%,620px);border-radius:16px 16px 0 0;box-shadow:0 -4px 22px rgba(15,23,42,.3)}
 .has-panel .pjm-btns{display:flex}
 .has-panel .pjm-legend{display:none}
 .pjm-over{gap:6px}
 .pjm-chips{flex-wrap:nowrap;overflow-x:auto;width:100%;padding:2px 2px 6px;scrollbar-width:none}
 .pjm-chip{flex:none}
 .pjm-sum{gap:7px;padding:0 10px}
 .pjm-sum b{font-size:14px}
 .pjm-sum span{font-size:13px}
 .pjm-b{padding:0 10px}
 .pjm-opts label{min-height:38px}
 .pjm-pre button{min-height:38px}
}
@media(max-width:480px){.pjm-sum span{display:none}}
`;
