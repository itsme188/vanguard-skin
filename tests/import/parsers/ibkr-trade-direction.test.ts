import { describe, expect, it } from "vitest";
import { parseIbkrActivity } from "@/lib/import/parsers/ibkr-activity";
import {
  ibkrExecutionTimeNote,
  ibkrTradeDirectionNote,
  ibkrTradeOrderKey,
  ibkrTradeOrderKeyOfNotes,
  readIbkrTradeDirection,
} from "@/lib/import/ibkr-trade-direction";
const header="Trades,Header,DataDiscriminator,Asset Category,Currency,Symbol,Date/Time,Quantity,T. Price,C. Price,Proceeds,Comm/Fee,Basis,Realized P/L,MTM P/L,Code";
describe("IBKR direction evidence",()=>{
 it.each(["O","C;P","C;O;P"])("retains %s without changing the import identity",code=>{
   const row=`Trades,Data,Order,Stocks,USD,TEST,"2026-08-28, 10:28:55",-10,100,100,1000,-1,0,0,0,${code}`;
   const tx=parseIbkrActivity(header+"\n"+row,"test.csv").transactions[0];
   expect(tx.type).toBe("SELL");
   expect(tx.sourceKey).toBe("ibkr:trade:2026-08-28:TEST:-10:1000");
   expect(readIbkrTradeDirection(tx.notes)).toEqual({open:code.includes("O"),close:code.includes("C"),time:"2026-08-28 10:28:55"});
 });
 it("does not interpret incidental letters in another broker code as open/close",()=>{
   const row='Trades,Data,Order,Stocks,USD,TEST,"2026-08-28, 10:28:55",-10,100,100,1000,-1,0,0,0,Co;CP';
   const notes=parseIbkrActivity(header+"\n"+row,"test.csv").transactions[0].notes;
   expect(readIbkrTradeDirection(notes)).toBeNull();
   // Only the execution-time line, which every Trades row carries (2026-11-27).
   expect(notes).toBe("IBKR execution time: 2026-08-28 10:28:55");
 });
});

describe("ibkrTradeOrderKey (plan ruling D5: one replay order within a trade date)",()=>{
 it("phase 1: an evening fill from the day before that rolled onto this trade date",()=>{
   expect(ibkrTradeOrderKey("2026-12-07 22:30:00","2026-12-08",false,true)).toBe("1 2026-12-07 22:30:00");
   expect(ibkrTradeOrderKey("2026-12-07 22:30:00","2026-12-08",true,true)).toBe("1 2026-12-07 22:30:00");
 });
 it("phase 2: a stamp on the trade date itself, including a legacy evening row not yet repaired",()=>{
   expect(ibkrTradeOrderKey("2026-12-07 22:30:00","2026-12-07",false,true)).toBe("2 2026-12-07 22:30:00");
   expect(ibkrTradeOrderKey("2026-12-08 10:00:00","2026-12-08",true,true)).toBe("2 2026-12-08 10:00:00");
 });
 it("phases 0 and 3: no time sorts openings first and closes last",()=>{
   expect(ibkrTradeOrderKey(null,"2026-12-08",true,true)).toBe("0");
   expect(ibkrTradeOrderKey(null,"2026-12-08",false,true)).toBe("3");
 });
 it("a stamp that belongs to another trade date counts as no usable time",()=>{
   expect(ibkrTradeOrderKey("2026-12-02 10:00:00","2026-12-08",true,true)).toBe("0");
   expect(ibkrTradeOrderKey("2026-12-02 10:00:00","2026-12-08",false,true)).toBe("3");
   // A stamp after the trade date never belongs to it.
   expect(ibkrTradeOrderKey("2026-12-09 10:00:00","2026-12-08",false,true)).toBe("3");
   // An earlier-day stamp before 20:00 on a trading day stays on its own day.
   expect(ibkrTradeOrderKey("2026-12-07 19:59:59","2026-12-08",true,true)).toBe("0");
   expect(ibkrTradeOrderKey("not a stamp","2026-12-08",false,true)).toBe("3");
 });
 it("Friday evening sorts before Sunday evening when both land on Monday",()=>{
   const friday=ibkrTradeOrderKey("2026-12-04 20:15:00","2026-12-07",false,true);
   const sunday=ibkrTradeOrderKey("2026-12-06 18:30:00","2026-12-07",true,true);
   expect(friday).toBe("1 2026-12-04 20:15:00");
   expect(sunday).toBe("1 2026-12-06 18:30:00");
   expect(friday.localeCompare(sunday)).toBeLessThan(0);
 });
 it("the four phases sort in order",()=>{
   const keys=[
     ibkrTradeOrderKey(null,"2026-12-08",false,true),
     ibkrTradeOrderKey("2026-12-08 09:30:00","2026-12-08",false,true),
     ibkrTradeOrderKey("2026-12-07 23:00:00","2026-12-08",false,true),
     ibkrTradeOrderKey(null,"2026-12-08",true,true),
   ];
   expect([...keys].sort((a,b)=>a.localeCompare(b))).toEqual(["0","1 2026-12-07 23:00:00","2 2026-12-08 09:30:00","3"]);
 });
 it("R-F1: without direction evidence a time never gives phase 1 or 2",()=>{
   for(const time of ["2026-12-07 22:30:00","2026-12-08 10:00:00",null]){
     expect(ibkrTradeOrderKey(time,"2026-12-08",true,false)).toBe("0");
     expect(ibkrTradeOrderKey(time,"2026-12-08",false,false)).toBe("3");
   }
 });
});

describe("ibkrTradeOrderKeyOfNotes (R-F1: the one reader the replay callers use)",()=>{
 it("a row with only the execution-time line orders exactly as a row with no time",()=>{
   for(const stamp of ["2026-12-07, 22:30:00","2026-12-08, 10:00:00"]){
     const line=ibkrExecutionTimeNote(stamp)!;
     expect(ibkrTradeOrderKeyOfNotes(line,"2026-12-08",true)).toBe(ibkrTradeOrderKeyOfNotes(null,"2026-12-08",true));
     expect(ibkrTradeOrderKeyOfNotes(line,"2026-12-08",false)).toBe(ibkrTradeOrderKeyOfNotes(null,"2026-12-08",false));
   }
   expect(ibkrTradeOrderKeyOfNotes(null,"2026-12-08",true)).toBe("0");
   expect(ibkrTradeOrderKeyOfNotes(null,"2026-12-08",false)).toBe("3");
 });
 it("a direction note (with or without the line) keeps the broker-time phases",()=>{
   const rolled=ibkrTradeDirectionNote("C","2026-12-07, 22:30:00")!;
   expect(ibkrTradeOrderKeyOfNotes(rolled,"2026-12-08",false)).toBe("1 2026-12-07 22:30:00");
   const both=`${ibkrTradeDirectionNote("O","2026-12-08, 10:00:00")!}\n${ibkrExecutionTimeNote("2026-12-08, 10:00:00")!}`;
   expect(ibkrTradeOrderKeyOfNotes(both,"2026-12-08",true)).toBe("2 2026-12-08 10:00:00");
 });
});
