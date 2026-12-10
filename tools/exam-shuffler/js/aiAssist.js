/* Gemini fallback: only anomalous question blocks, explicit consent, local label repair. */
import {readDocx} from "./docx/docxReader.js";
import {loadDocument,getDocumentBody,writeRawDocument} from "./docx/docxWriter.js";
import {splitQuestions} from "./docx/questionSplitter.js?v=12.10.3";
const W="http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const M="http://schemas.openxmlformats.org/officeDocument/2006/math";
const LETTERS=["A","B","C","D"];
const validLabel=x=>LETTERS.includes(x);
export function isAnomalous(q){
 const ls=(q.choices||[]).map(c=>c.label);
 return ls.length!==4||new Set(ls).size!==4||ls.some(x=>!validLabel(x))||q.correctCount!==1;
}
function node(tag,cls,text){
 const n=document.createElement(tag);n.className=cls||"";
 if(text!==undefined)n.textContent=text;return n;
}
function rowText(p){
 return Array.from(p.getElementsByTagName("*")).filter(x=>x.localName==="t"&&(x.namespaceURI===W||x.namespaceURI===M)).map(x=>x.textContent||"").join("");
}
function marked(p){
 return p.getElementsByTagNameNS(W,"u").length>0||Array.from(p.getElementsByTagNameNS(W,"color")).some(x=>/^(FF0000|C00000|RED)$/i.test(x.getAttributeNS(W,"val")||""))||p.getElementsByTagNameNS(W,"b").length>0;
}
function editable(p,text,i){
 // Only unlabeled, non-numbered, top-level paragraphs; never modify an existing label or question start.
 return i>0&&p.localName==="p"&&!!text.trim()&&!p.getElementsByTagNameNS(W,"numPr").length&&
 !/(?:^|[\s\t])(?:[A-Da-d]\s*[.):：、-]|\([A-Da-d]\)|(?:Câu|Question)\s*\d+|Q\s*\d+|\d+\s*[.):])/i.test(text)&&
 !/^(?:hết|the end|ghi chú|chú ý|lưu ý|đáp án|end of)/i.test(text.trim());
}
async function readRows(file,count,questions){
 const zip=await readDocx(file),xml=await loadDocument(zip),body=getDocumentBody(xml);
 const blocks=splitQuestions(body,count).questionBlocks,all=Array.from(body.childNodes);
 const items=[];
 for(const q of questions){
  const block=blocks[q.sourceIndex-1];if(!block)continue;
  const detected=(q.choices||[]).map(c=>c.label);
  const rows=block.nodes.map((p,i)=>{
   if(p.nodeType!==1||p.localName==="sectPr")return null;
   const text=rowText(p);const row=all.indexOf(p);
   if(row<0||!text.trim())return null;
   return {row,text:text.slice(0,1500),editable:editable(p,text,i)&&text.length<=1500,marked:marked(p)};
  }).filter(Boolean);
  if(rows.length>35||rows.some(r=>r.text.length>=1500))continue;
  items.push({id:q.sourceIndex,rows,detected,ambiguous:q.correctCount!==1});
 }
 return {items,zip,xml,all};
}
function session(){
 const config=window.AICLO_CONFIG;
 if(!config?.SUPABASE_URL||!config?.SUPABASE_PUBLISHABLE_KEY)throw new Error("Không tìm thấy cấu hình AI·CLO.");
 const ref=new URL(config.SUPABASE_URL).hostname.split(".")[0];
 let s;try{s=JSON.parse(localStorage.getItem("sb-"+ref+"-auth-token")||"null");}catch{}
 if(!s?.access_token||Number(s.expires_at||0)<=Date.now()/1000+20)throw new Error("Cần đăng nhập AI·CLO bằng tài khoản giảng viên/quản trị, sau đó bấm thử lại.");
 return {url:config.SUPABASE_URL,key:config.SUPABASE_PUBLISHABLE_KEY,token:s.access_token};
}
async function request(items){
 const s=session();
 const res=await fetch(s.url+"/functions/v1/exam-shuffler-assist",{
  method:"POST",headers:{"Content-Type":"application/json",apikey:s.key,Authorization:"Bearer "+s.token},
  body:JSON.stringify({items}),signal:AbortSignal.timeout(85000)
 });
 const json=await res.json().catch(()=>null);
 if(!res.ok||!json?.success||!Array.isArray(json.items))throw new Error(json?.error||(res.status===401?"Phiên đăng nhập đã hết hạn.":"AI không khả dụng ("+res.status+")."));
 return json;
}
function insertLabel(p,label){
 const doc=p.ownerDocument,run=doc.createElementNS(W,"w:r"),t=doc.createElementNS(W,"w:t");
 t.setAttributeNS("http://www.w3.org/XML/1998/namespace","xml:space","preserve");t.textContent=label+". ";run.appendChild(t);
 const first=Array.from(p.childNodes).find(x=>x.nodeType===1&&x.localName!=="pPr");
 p.insertBefore(run,first||null);
}
export async function offerAiAssist({file,analysis,count,container,onRepair,auto=true}){
 const abnormal=(analysis.questions||[]).filter(isAnomalous);
 if(!abnormal.length)return;
 const panel=node("section","border border-indigo-200 rounded-xl p-4 mb-4 bg-indigo-50");
 const title=node("h3","font-semibold text-indigo-900","AI hỗ trợ đề bất thường");
 const info=node("p","text-sm mt-2 text-slate-700",abnormal.length+" câu cần kiểm tra. AI chỉ nhận văn bản của câu lỗi (không gửi DOCX, ảnh, phần hành chính). Không tự tạo phương án hoặc sửa nội dung. Cần tài khoản AI·CLO có quyền giảng viên.");
 const login=node("a","text-sm text-blue-700 underline block mt-2","Mở AI·CLO để đăng nhập");login.href="../../ai-clo/";login.target="_blank";login.rel="noopener";
 const status=node("p","text-sm mt-2 text-slate-700","");status.setAttribute("role","status");
 const button=node("button","mt-3 rounded-lg px-4 py-2 bg-indigo-700 text-white font-medium","AI phân tích câu lỗi");button.type="button";
 const proposals=node("div","space-y-3 mt-3");
 panel.append(title,info,login,status,button,proposals);container.prepend(panel);
 let offset=0,busy=false,consent=false;
 async function start(){
  if(busy||!panel.isConnected)return;
  try{session();}catch(e){status.textContent=e.message;return;}
  if(!consent){
   if(!window.confirm("Cho phép gửi riêng văn bản của các câu bất thường tới Gemini qua máy chủ APMaths? Không gửi toàn bộ file hoặc ảnh. Hãy chỉ đồng ý nếu được phép chia sẻ đề thi.")){status.textContent="Không gửi dữ liệu. Bạn vẫn có thể sửa thủ công.";return;}
   consent=true;
  }
  busy=true;button.disabled=true;proposals.replaceChildren();
  try{
   const batch=abnormal.slice(offset,offset+5);
   if(!batch.length){status.textContent="Đã duyệt hết các câu bất thường.";return;}
   status.textContent="Đang phân tích câu lỗi: "+batch.map(q=>q.sourceIndex).join(", ")+"...";
   const source=await readRows(file,count,batch);
   if(!source.items.length){status.textContent="Câu quá dài hoặc cấu trúc không hỗ trợ. Vui lòng sửa file Word thủ công.";offset+=batch.length;return;}
   // Stay below the server payload limit without truncating individual questions.
   const send=[];
   for(const item of source.items){
    if(JSON.stringify({items:[...send,item]}).length>30000)break;
    send.push(item);
   }
   if(!send.length){status.textContent="Câu quá dài để gửi AI. Vui lòng sửa thủ công.";offset+=batch.length;return;}
   const response=await request(send);
   if(!panel.isConnected)return;
   status.textContent="Đã nhận đề xuất từ "+String(response.model||"Gemini")+". Kiểm tra trước khi áp dụng.";
   const selected=[];
   for(const result of response.items){
    const item=send.find(q=>q.id===result.id),q=batch.find(q=>q.sourceIndex===result.id);
    if(!item||!q)continue;
    const card=node("div","p-3 rounded-lg bg-white border");
    card.append(node("p","font-semibold","Câu "+result.id),node("p","text-sm mt-1 whitespace-pre-wrap",String(result.note||"AI chưa có nhận định.")));
    const used=new Set(item.detected),seenRows=new Set();
    for(const fix of Array.isArray(result.labels)?result.labels:[]){
     const row=item.rows.find(r=>r.row===fix.row&&r.editable);
     if(!row||!validLabel(fix.label)||used.has(fix.label)||seenRows.has(fix.row))continue;
     used.add(fix.label);seenRows.add(fix.row);
     const label=node("label","flex gap-2 items-start mt-2 text-sm");
     const check=node("input","mt-1");check.type="checkbox";
     label.append(check,node("span","whitespace-pre-wrap","Thêm nhãn "+fix.label+". vào đoạn gốc: "+row.text));
     card.append(label);selected.push({check,row,fix});
    }
    if(item.ambiguous&&validLabel(result.correct)&&item.detected.includes(result.correct)){
     const answer=node("button","mt-2 px-3 py-1.5 border rounded-lg text-sm text-indigo-800","Chọn đáp án AI đề xuất: "+result.correct);
     answer.type="button";answer.onclick=()=>{
      if(!panel.isConnected)return;
      const radio=container.querySelector('[data-question-index="'+(result.id-1)+'"] .correct-radio[value="'+result.correct+'"]');
      if(radio){radio.checked=true;answer.textContent="Đã chọn "+result.correct+" (có thể sửa lại)";}
     };card.append(answer);
    }
    proposals.append(card);
   }
   if(!proposals.childNodes.length)proposals.append(node("p","text-sm","AI không đề xuất chỉnh sửa an toàn. Hãy kiểm tra thủ công."));
   if(selected.length){
    const apply=node("button","px-4 py-2 rounded-lg bg-emerald-700 text-white font-medium","Áp dụng nhãn đã chọn và kiểm tra lại");apply.type="button";
    apply.onclick=async()=>{
     const picks=selected.filter(x=>x.check.checked);
     if(!picks.length){status.textContent="Chưa chọn nhãn nào.";return;}
     apply.disabled=true;
     try{
      for(const {row,fix} of picks){const p=source.all[row.row];if(!p||p.localName!=="p")throw new Error("Vị trí đoạn không hợp lệ.");insertLabel(p,fix.label);}
      writeRawDocument(source.zip,source.xml);
      const blob=await source.zip.generateAsync({type:"blob",mimeType:"application/vnd.openxmlformats-officedocument.wordprocessingml.document"});
      if(!panel.isConnected)return;
      await onRepair(new File([blob],file.name,{type:blob.type}));
     }catch(e){if(panel.isConnected)status.textContent="Không áp dụng được: "+e.message;}
     finally{apply.disabled=false;}
    };proposals.append(apply);
   }
   // Do not silently skip a question that was excluded by the size limit.
   const last=send[send.length-1].id;offset+=batch.findIndex(q=>q.sourceIndex===last)+1;
   button.textContent=offset<abnormal.length?"Phân tích nhóm câu lỗi tiếp theo":"Đã phân tích hết";
  }catch(e){if(panel.isConnected)status.textContent="AI: "+e.message+" Bạn có thể tiếp tục sửa thủ công.";}
  finally{busy=false;button.disabled=offset>=abnormal.length;}
 }
 button.onclick=start;
 if(auto)await start();
}
