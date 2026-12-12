import{s as b}from"./index-kwomlj8e.js";const d={logo_url:null,logo_width:120,company_name:"Malkia Wellness Group Ltd",company_tagline:"Reimagining Motherhood",primary_color:"#85c2be"};async function v(){try{const{data:t}=await b.from("system_settings").select("value").eq("key","report_templates").maybeSingle();if(t!=null&&t.value&&typeof t.value=="object")return{...d,...t.value}}catch{}return d}const e=t=>t==null?"":String(t).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#039;"),c=t=>t==null||isNaN(t)?"0":Number(Math.abs(t)).toLocaleString(void 0,{maximumFractionDigits:2}),r=t=>t==null||isNaN(t)?"—":Math.round(t).toLocaleString();async function $(t){const a=window.open("","_blank");if(!a){alert("Could not open the transfer note — please allow pop-ups for this site, then use the PDF button in the Stock Transfer Register.");return}a.document.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>Loading…</title></head><body style="font-family:sans-serif;padding:40px;color:#666">Preparing transfer note…</body></html>');const n=await v(),l=n.primary_color||"#85c2be",p=new Date().toLocaleString("en-GB"),i=!!t.showValues,g=t.lines.reduce((o,s)=>o+Math.abs(s.qty||0),0),m=t.lines.reduce((o,s)=>o+Math.abs(s.qty||0)*(s.cost||0),0),f=t.lines.map((o,s)=>{const y=Math.abs(o.qty||0)*(o.cost||0);return`<tr>
      <td class="num mono" style="color:#aaa">${s+1}</td>
      <td class="mono">${e(o.sku||"")}</td>
      <td>${e(o.name)}</td>
      <td class="num"><strong>${c(o.qty)}</strong></td>
      ${i?`<td class="num">${r(o.cost)}</td><td class="num">${r(y)}</td>`:""}
    </tr>`}).join(""),x=i?6:4,u=`<tr class="total-row">
    <td colspan="3"><strong>TOTAL · ${t.lines.length} item${t.lines.length===1?"":"s"}</strong></td>
    <td class="num"><strong>${c(g)}</strong></td>
    ${i?`<td></td><td class="num"><strong>${r(m)}</strong></td>`:""}
  </tr>`,h=n.logo_url?`<img src="${n.logo_url}" alt="Logo" style="width:${n.logo_width}px;height:auto;object-fit:contain" />`:'<div class="logo-mark"><div class="logo-inner"></div></div>';a.document.open(),a.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>Transfer Note ${e(t.ref)}</title>
    <link href="https://fonts.googleapis.com/css2?family=Syne:wght@700;800&family=DM+Mono:wght@500&family=Instrument+Sans:wght@500;600&display=swap" rel="stylesheet">
    <style>
      *{margin:0;padding:0;box-sizing:border-box}
      body{font-family:'Instrument Sans','Helvetica Neue',sans-serif;color:#1a1a1a;background:#fff}
      .page{max-width:820px;margin:0 auto}
      .header{display:flex;justify-content:space-between;align-items:center;padding:24px 40px;background:${l};color:#fff}
      .logo-area{display:flex;align-items:center;gap:14px}
      .logo-mark{width:44px;height:44px;border-radius:12px;background:rgba(255,255,255,.2);display:flex;align-items:center;justify-content:center}
      .logo-inner{width:20px;height:20px;border-radius:50%;background:rgba(255,255,255,.5)}
      .company-name{font-family:'Syne',serif;font-size:20px;font-weight:800;letter-spacing:-.3px;color:#fff}
      .company-sub{font-size:10px;color:rgba(255,255,255,.75);margin-top:3px}
      .doc-title{font-family:'Syne',serif;font-size:22px;font-weight:800;text-align:right;color:#fff}
      .doc-meta{font-family:'DM Mono',monospace;font-size:10px;color:rgba(255,255,255,.7);text-align:right;margin-top:4px;line-height:1.6}
      .content{padding:24px 40px}
      .route{display:flex;align-items:stretch;gap:14px;margin-bottom:22px}
      .loc{flex:1;background:#f9f9f9;border:1px solid #eee;border-radius:10px;padding:12px 14px}
      .loc-label{font-family:'DM Mono',monospace;font-size:8.5px;color:#999;text-transform:uppercase;letter-spacing:1px;margin-bottom:5px}
      .loc-val{font-size:14px;font-weight:600}
      .arrow{display:flex;align-items:center;font-size:22px;color:${l};font-weight:800}
      table{width:100%;border-collapse:collapse;font-size:11px;margin-bottom:22px}
      th{text-align:left;padding:7px 8px;background:#f5f5f5;border-bottom:2px solid #ddd;font-family:'DM Mono',monospace;font-size:9px;text-transform:uppercase;letter-spacing:.8px;color:#888}
      td{padding:7px 8px;border-bottom:1px solid #f0f0f0;vertical-align:top}
      .num{text-align:right;font-family:'DM Mono',monospace}
      .mono{font-family:'DM Mono',monospace}
      .total-row td{background:#f5f5f5;padding:9px 8px;border-top:2px solid #ddd;border-bottom:none;font-size:12px}
      .notes{font-size:11px;color:#555;background:#fafafa;border:1px solid #eee;border-radius:8px;padding:10px 12px;margin-bottom:26px}
      .sigs{display:flex;gap:40px;margin-top:36px}
      .sig{flex:1}
      .sig-line{border-top:1px solid #999;margin-top:34px;padding-top:6px;font-size:10px;color:#777;font-family:'DM Mono',monospace;text-transform:uppercase;letter-spacing:.5px}
      .footer{margin-top:30px;padding-top:14px;border-top:1px solid #eee;font-size:9.5px;color:#999;display:flex;justify-content:space-between}
      @media print{
        @page{size:A4 portrait;margin:10mm}
        .header{-webkit-print-color-adjust:exact;print-color-adjust:exact}
      }
    </style>
  </head><body>
    <div class="page">
      <div class="header">
        <div class="logo-area">
          ${h}
          <div>
            <div class="company-name">${e(n.company_name)}</div>
            <div class="company-sub">${e(n.company_tagline)} · Stock Transfer Note</div>
          </div>
        </div>
        <div>
          <div class="doc-title">Transfer Note</div>
          <div class="doc-meta">
            Ref: ${e(t.ref)}<br>
            Date: ${e(t.date)}<br>
            Printed: ${p}${t.postedBy?`<br>By: ${e(t.postedBy)}`:""}
          </div>
        </div>
      </div>

      <div class="content">
        <div class="route">
          <div class="loc"><div class="loc-label">From</div><div class="loc-val">${e(t.fromLabel)}</div></div>
          <div class="arrow">&rarr;</div>
          <div class="loc"><div class="loc-label">To</div><div class="loc-val">${e(t.toLabel)}</div></div>
        </div>

        <table>
          <thead><tr>
            <th style="width:36px;text-align:right">#</th>
            <th style="width:90px">SKU</th>
            <th>Product</th>
            <th style="width:70px;text-align:right">Qty</th>
            ${i?'<th style="width:90px;text-align:right">Unit Cost</th><th style="width:100px;text-align:right">Value</th>':""}
          </tr></thead>
          <tbody>
            ${f||`<tr><td colspan="${x}" style="text-align:center;color:#999;padding:20px">No items.</td></tr>`}
            ${u}
          </tbody>
        </table>

        ${t.notes?`<div class="notes"><strong>Notes:</strong> ${e(t.notes)}</div>`:""}

        <div class="sigs">
          <div class="sig"><div class="sig-line">Released by (name &amp; signature)</div></div>
          <div class="sig"><div class="sig-line">Received by (name &amp; signature)</div></div>
        </div>

        <div class="footer">
          <span>${e(n.company_name)} · Stock Transfer Note ${e(t.ref)}</span>
          <span>Total stock unchanged — internal movement only</span>
        </div>
      </div>
    </div>
    <script>
      const ready = () => { try { window.focus(); window.print(); } catch(e){} }
      const img = document.querySelector('img')
      if (img && !img.complete) {
        img.addEventListener('load', ready); img.addEventListener('error', ready)
        setTimeout(ready, 2000)
      } else if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(ready).catch(ready)
      } else { setTimeout(ready, 400) }
    <\/script>
  </body></html>`),a.document.close()}export{$ as p};
