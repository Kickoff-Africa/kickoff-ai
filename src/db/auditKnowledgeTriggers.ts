// Checks that every question in the knowledge base documents, plus typical schedule and airline
// questions, is routed to the right document by knowledge/triggers.json.
// Run after editing a document or triggers.json:  npm run kb:audit
// It tests routing only (no embeddings); exits 1 if any question is not routed.
import fs from 'node:fs';
import path from 'node:path';
import { matchKnowledgeTriggers as m } from '../services/knowledgeTriggers';

const dir = path.join(__dirname, '../../knowledge/');
let failures = 0;
function report(line: string): void { failures++; console.log(line); }

const faq=['faan-passenger-faq','faq-for-civil-building','faqs-for-lws','faan-electrical-department-faqs','faan-consolidated-faq-handbook','laws-and-regulations-faqs-part-1','laws-and-regulations-faqs-part-2'];
let total = 0;
for (const slug of faq) {
  const lines=fs.readFileSync(dir+slug+'.txt','utf8').replace(/\r/g,'').split('\n').map(l=>l.trim());
  const qs=lines.filter(l=>l.endsWith('?')).map(l=>l.replace(/^(\d+(\.\d+)*\.?\s+|Q:\s*)/,''));
  let docMiss=0;
  for (const q of qs) { total++; const got=m(q); if(!got.includes(slug) && !(slug.startsWith('laws-') && got.some(g=>g.startsWith('laws-')))) { docMiss++; report(`MISS ${slug} | ${q} -> ${JSON.stringify(got)}`);} }
  console.log(slug.padEnd(40), `${qs.length-docMiss}/${qs.length} routed`);
}
console.log(`FAQ questions: ${total - failures}/${total} routed\n`);

const places: Record<string,string[]> = {
 'akure-domestic-flight-schedule':['Akure'],'benin-domestic-flight-schedule':['Benin'],'calabar-domestic-flight-schedule':['Calabar'],
 'ibadan-domestic-flight-schedule':['Ibadan'],'kaduna-domestic-flight-schedule':['Kaduna'],'katsina-domestic-flight-schedule':['Katsina'],
 'sokoto-domestic-flight-schedule':['Sokoto'],'abuja-terminal-b-weekly-airline-schedule':['Abuja'] };
const templates=(p:string,a:string)=>[`flights to ${p}`,`${p} flight schedule`,`What time does ${a} fly from ${p}?`,`Is there a flight from ${p} on Monday?`,`${a} ${p} flights today`,`Which airlines fly to ${p}?`,`when does the next flight leave ${p}`,`flights leaving ${p} tomorrow`,`${p} departures`];
let n = 0;
const before = failures;
for (const [slug,ps] of Object.entries(places)) for (const p of ps) for (const a of ['Air Peace','Arik','Rano Air','United Nigeria']) for (const q of templates(p,a)) { n++; if(!m(q).includes(slug)){report(`MISS ${slug} | ${q}`);} }
// airlines/destinations doc
const al=['Emirates','Qatar Airways','Turkish Airlines','British Airways','Delta','Lufthansa','KLM','Air France','Ethiopian Airlines','Virgin Atlantic','EgyptAir','RwandAir','Kenya Airways','Uganda Airlines','Air Gabon','Africa World Airlines','Air Peace','Arik Air','Overland Airways','Green Africa','Rano Air','Max Air','Umza Air','Aero Contractors','Ibom Air','Enugu Air','ValueJet','United Nigeria'];
for (const a of al) for (const q of [`Does ${a} fly from Lagos?`,`${a}`,`Where does ${a} go?`,`Which terminal is ${a}?`]) { n++; if(!m(q).includes('airlines-and-destinations')){report(`MISS airlines | ${q}`);} }
for (const d of ['Dubai','London','Accra','Johannesburg','Doha','Istanbul','Atlanta','New York','Frankfurt','Nairobi','Cairo','Casablanca','Lome','Kigali','Addis Ababa','Amsterdam','Washington','Entebbe']) for (const q of [`flights to ${d}`,`How do I get to ${d} from Lagos?`,`international flights`]) { n++; if(!m(q).includes('airlines-and-destinations')){report(`MISS destination | ${q}`);} }
for (const q of ['Which airlines operate at Owerri?','Which airlines fly out of Port Harcourt?','airlines in Enugu','Which airlines are in Jos','who flies to Yola','airlines at Kano','airlines at Lagos MM1','what airlines are in Abuja']) { n++; if(!m(q).includes('airlines-and-destinations')){report(`MISS airports | ${q}`);} }
console.log(`Schedule and airline questions: ${n - (failures - before)}/${n} routed`);
if (failures > 0) process.exit(1);
