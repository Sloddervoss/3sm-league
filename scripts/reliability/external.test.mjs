import test from 'node:test';
import assert from 'node:assert/strict';
import { check } from './external.mjs';
for(const [name,status,body,error] of [['valid',200,{version:'1',sha256:'a'.repeat(64)},null],['html',200,{},'body'],['offline',530,{},'http']]) test(name,async()=>{
 const result=await check(async()=>Response.json(body,{status}));assert.equal(result.error,error);assert.equal(result.ok,!error);
});
