import{s as q}from"./index-kwomlj8e.js";import{p as N}from"./printDocument-BmPn4ovG.js";const M={logo_url:null,logo_position:"left",logo_width:120,company_name:"Malkia Wellness Group Ltd",company_tagline:"Reimagining Motherhood",primary_color:"#85c2be"};async function E(){try{const{data:a}=await q.from("system_settings").select("value").eq("key","report_templates").maybeSingle();if(a!=null&&a.value&&typeof a.value=="object")return{...M,...a.value}}catch{}return M}const e=a=>a==null?"":String(a).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#039;"),r=a=>a==null||isNaN(a)?"—":Math.round(a).toLocaleString(),f=a=>a==null||isNaN(a)?"0":Number(a).toLocaleString(void 0,{maximumFractionDigits:2});async function U(a,s){if(a.length===0){alert("Nothing to print — the current filter has no items.");return}const c=await E(),z=c.primary_color||"#85c2be",T=new Date().toLocaleString("en-GB"),h=a.some(t=>t.cost_price!=null),v=a.some(t=>t.selling_price!=null),p=a.some(t=>t.value!=null),g=a.some(t=>t.potential_revenue!=null),u=a.some(t=>t.margin!=null),m=a.some(t=>t.reorder_point!=null),_=a.reduce((t,l)=>t+(l.qty_on_hand||0),0),b=p?a.reduce((t,l)=>t+(l.value||0),0):0,x=g?a.reduce((t,l)=>t+(l.potential_revenue||0),0):0,k=u&&a.length>0?Math.round(a.reduce((t,l)=>t+(l.margin||0),0)/a.length):0,y=a.filter(t=>(t.qty_on_hand||0)===0).length,$=a.filter(t=>{const l=t.qty_on_hand||0,o=t.reorder_point??10;return l>0&&l<=o}).length,n=[{label:"#",align:"right",width:"40px"},{label:"SKU",width:"90px"},{label:"Product"},{label:"Category",width:"120px"}];a.some(t=>t.unit)&&n.push({label:"Unit",width:"60px"}),n.push({label:"Qty",align:"right",width:"70px"}),m&&n.push({label:"Reorder",align:"right",width:"70px"}),h&&n.push({label:"Cost",align:"right",width:"80px"}),v&&n.push({label:"Selling",align:"right",width:"80px"}),p&&n.push({label:"Stock Value",align:"right",width:"110px"}),g&&n.push({label:"Pot. Revenue",align:"right",width:"110px"}),u&&n.push({label:"Margin %",align:"right",width:"70px"});const D=n.map(t=>`<th style="text-align:${t.align||"left"}${t.width?`;width:${t.width}`:""}">${e(t.label)}</th>`).join(""),L=(t,l=10)=>t===0?'<span class="pill pill-r">OUT</span>':t<=l?'<span class="pill pill-y">LOW</span>':"",j=a.map((t,l)=>{const o=[];return o.push(`<td class="num mono" style="color:#aaa">${l+1}</td>`),o.push(`<td class="mono">${e(t.sku)}</td>`),o.push(`<td>${e(t.name)} ${L(t.qty_on_hand||0,t.reorder_point??10)}</td>`),o.push(`<td>${e(t.category)}</td>`),a.some(R=>R.unit)&&o.push(`<td class="mono" style="color:#888">${e(t.unit||"")}</td>`),o.push(`<td class="num"><strong>${f(t.qty_on_hand||0)}</strong></td>`),m&&o.push(`<td class="num mono" style="color:#888">${f(t.reorder_point||0)}</td>`),h&&o.push(`<td class="num">${r(t.cost_price)}</td>`),v&&o.push(`<td class="num">${r(t.selling_price)}</td>`),p&&o.push(`<td class="num">${r(t.value)}</td>`),g&&o.push(`<td class="num">${r(t.potential_revenue)}</td>`),u&&o.push(`<td class="num mono" style="color:${(t.margin||0)>=30?"#1a7a4a":(t.margin||0)>=15?"#d48744":"#c0392b"}">${t.margin!=null?t.margin+"%":"—"}</td>`),`<tr>${o.join("")}</tr>`}).join(""),i=[];let d=0;i.push(`<td colspan="${a.some(t=>t.unit)?5:4}"><strong>TOTALS · ${a.length} items</strong></td>`),d+=a.some(t=>t.unit)?5:4,i.push(`<td class="num"><strong>${f(_)}</strong></td>`),d++,m&&(i.push("<td></td>"),d++),h&&(i.push("<td></td>"),d++),v&&(i.push("<td></td>"),d++),p&&(i.push(`<td class="num"><strong>${r(b)}</strong></td>`),d++),g&&(i.push(`<td class="num"><strong>${r(x)}</strong></td>`),d++),u&&(i.push(`<td class="num mono"><strong>${k}%</strong></td>`),d++);const P=`<tr class="total-row">${i.join("")}</tr>`,S=(s.filters||[]).filter(t=>t.value&&t.value!=="all"&&t.value!=="All").map(t=>`<span class="filter-chip"><span class="filter-label">${e(t.label)}:</span> ${e(t.value)}</span>`).join(""),A=c.logo_url?`<img src="${c.logo_url}" alt="Logo" style="width:${c.logo_width}px;height:auto;object-fit:contain" />`:'<div class="logo-mark"><div class="logo-inner"></div></div>',H=s.reportType==="valuation"?`
        <div class="stat"><div class="stat-label">Stock Value (at cost)</div><div class="stat-val blue">TZS ${r(b)}</div></div>
        <div class="stat"><div class="stat-label">Potential Revenue</div><div class="stat-val green">TZS ${r(x)}</div></div>
        <div class="stat"><div class="stat-label">Potential GP</div><div class="stat-val amber">TZS ${r(x-b)}</div></div>
        <div class="stat"><div class="stat-label">Avg Margin</div><div class="stat-val">${k}%</div></div>
        <div class="stat"><div class="stat-label">Stock Alerts</div><div class="stat-val red">${y+$}</div></div>
      `:`
        <div class="stat"><div class="stat-label">Active Products</div><div class="stat-val blue">${a.length}</div></div>
        <div class="stat"><div class="stat-label">Total Units</div><div class="stat-val">${f(_)}</div></div>
        <div class="stat"><div class="stat-label">Out of Stock</div><div class="stat-val red">${y}</div></div>
        <div class="stat"><div class="stat-label">Low Stock</div><div class="stat-val amber">${$}</div></div>
        <div class="stat"><div class="stat-label">Healthy Stock</div><div class="stat-val green">${a.length-y-$}</div></div>
      `,w=N(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${e(s.title)}</title>
    <link href="https://fonts.googleapis.com/css2?family=Syne:wght@700;800&family=DM+Mono:wght@500&family=Instrument+Sans:wght@500;600&display=swap" rel="stylesheet">
    <style>
      *{margin:0;padding:0;box-sizing:border-box}
      body{font-family:'Instrument Sans','Helvetica Neue',sans-serif;color:#1a1a1a;background:#fff}
      .page{max-width:1100px;margin:0 auto}
      .header{display:flex;justify-content:space-between;align-items:center;padding:24px 40px;background:${z};color:#fff}
      .logo-area{display:flex;align-items:center;gap:14px}
      .logo-mark{width:44px;height:44px;border-radius:12px;background:rgba(255,255,255,.2);display:flex;align-items:center;justify-content:center}
      .logo-inner{width:20px;height:20px;border-radius:50%;background:rgba(255,255,255,.5)}
      .company-name{font-family:'Syne',serif;font-size:20px;font-weight:800;letter-spacing:-.3px;color:#fff}
      .company-sub{font-size:10px;color:rgba(255,255,255,.75);margin-top:3px}
      .doc-title{font-family:'Syne',serif;font-size:22px;font-weight:800;text-align:right;color:#fff}
      .doc-meta{font-family:'DM Mono',monospace;font-size:10px;color:rgba(255,255,255,.7);text-align:right;margin-top:4px;line-height:1.6}
      .content{padding:24px 40px}
      .filter-row{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:18px}
      .filter-chip{background:#f5f5f5;border:1px solid #e5e5e5;border-radius:14px;padding:4px 10px;font-size:10px;color:#444}
      .filter-label{font-family:'DM Mono',monospace;font-size:9px;color:#999;text-transform:uppercase;letter-spacing:.5px;margin-right:4px}
      .stats{display:flex;gap:10px;margin-bottom:20px}
      .stat{flex:1;background:#f9f9f9;border:1px solid #eee;border-radius:8px;padding:11px 13px}
      .stat-label{font-family:'DM Mono',monospace;font-size:8.5px;color:#999;text-transform:uppercase;letter-spacing:1px;margin-bottom:5px}
      .stat-val{font-family:'DM Mono',monospace;font-size:15px;font-weight:700}
      .stat-val.green{color:#1a7a4a} .stat-val.blue{color:#2563eb}
      .stat-val.amber{color:#d48744} .stat-val.red{color:#c0392b}
      table{width:100%;border-collapse:collapse;font-size:10.5px;table-layout:auto}
      th{text-align:left;padding:7px 8px;background:#f5f5f5;border-bottom:2px solid #ddd;font-family:'DM Mono',monospace;font-size:9px;text-transform:uppercase;letter-spacing:.8px;color:#888;position:sticky;top:0}
      td{padding:6px 8px;border-bottom:1px solid #f0f0f0;vertical-align:top}
      .num{text-align:right;font-family:'DM Mono',monospace}
      .mono{font-family:'DM Mono',monospace}
      .pill{display:inline-block;padding:1px 6px;border-radius:8px;font-size:8.5px;font-weight:700;margin-left:4px;vertical-align:middle}
      .pill-y{background:#fef9e7;color:#b8860b}
      .pill-r{background:#fee;color:#c0392b}
      .total-row td{background:#f5f5f5;padding:8px;border-top:2px solid #ddd;border-bottom:none;font-size:11px}
      tbody tr:nth-child(even):not(.total-row) td{background:#fcfcfc}
      .footer{margin-top:18px;padding-top:14px;border-top:1px solid #eee;font-size:9.5px;color:#999;display:flex;justify-content:space-between}
      @media print{
        body{padding:0}
        .content{padding:18px 28px}
        @page{size:A4 landscape;margin:8mm 6mm}
        .header{-webkit-print-color-adjust:exact;print-color-adjust:exact}
        thead{display:table-header-group}
        tr{page-break-inside:avoid}
        .total-row{page-break-before:avoid}
      }
    </style>
  </head><body>
    <div class="page">
      <div class="header">
        <div class="logo-area">
          ${A}
          <div>
            <div class="company-name">${e(c.company_name)}</div>
            <div class="company-sub">${e(c.company_tagline)} · ${e(s.title)}</div>
          </div>
        </div>
        <div>
          <div class="doc-title">${e(s.title)}</div>
          <div class="doc-meta">
            As at: ${e(s.asAt)}<br>
            Generated: ${T}<br>
            ${a.length} item${a.length===1?"":"s"}${s.generatedBy?`<br>By: ${e(s.generatedBy)}`:""}
          </div>
        </div>
      </div>

      <div class="content">
        ${S?`<div class="filter-row">${S}</div>`:""}

        <div class="stats">${H}</div>

        <table>
          <thead><tr>${D}</tr></thead>
          <tbody>
            ${j}
            ${P}
          </tbody>
        </table>

        <div class="footer">
          <span>${e(c.company_name)} · ${e(s.title)}</span>
          <span>Page <span class="pageno"></span></span>
        </div>
      </div>
    </div>
    <script>
      // Wait for fonts + logo image (if any) before firing the print
      // dialog. Logo loading is the slow path — without this, the print
      // preview renders with a missing image.
      const ready = () => { try { window.focus(); window.print(); } catch(e){} }
      const img = document.querySelector('img')
      if (img && !img.complete) {
        img.addEventListener('load', ready)
        img.addEventListener('error', ready)
        // Safety net: print after 2s even if the logo is wedged
        setTimeout(ready, 2000)
      } else if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(ready).catch(ready)
      } else {
        setTimeout(ready, 400)
      }
    <\/script>
  </body></html>`);!w.ok&&w.error&&alert(w.error)}export{U as e};
