const BASE='http://127.0.0.1:8000/api';
export async function api(path, options={}) { const res=await fetch(BASE+path,{headers:{'Content-Type':'application/json',...(options.headers||{})},...options}); if(!res.ok){const body=await res.json().catch(()=>({}));throw new Error(body.detail||`Request failed (${res.status})`)} return res.json(); }
