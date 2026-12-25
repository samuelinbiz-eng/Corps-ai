"use strict";

const {initializeApp}=require("firebase-admin/app");
const {getFirestore,FieldValue,Timestamp}=require("firebase-admin/firestore");
const {PLANS}=require("../src/policy");

const [uid,plan,expiryArg]=process.argv.slice(2);
if(!uid||!PLANS[plan]||(plan!=="free"&&!expiryArg)){
  console.error("Usage: npm run set-plan -- <firebase-uid> <free|standard|pro|ultra> [expiry-YYYY-MM-DD]");
  if(plan!=="free"&&!expiryArg)console.error("Paid plans require an expiry date.");
  process.exitCode=1;
}else{
  initializeApp();
  const expiry=expiryArg?new Date(`${expiryArg}T23:59:59.999Z`):null;
  if(expiryArg&&(!/^\d{4}-\d{2}-\d{2}$/.test(expiryArg)||Number.isNaN(expiry.getTime())||expiry.toISOString().slice(0,10)!==expiryArg||expiry.getTime()<=Date.now())){
    console.error("Expiry must be a valid YYYY-MM-DD date.");
    process.exitCode=1;
  }else{
    getFirestore().doc(`users/${uid}/entitlements/current`).set({
      plan,source:"manual-admin",updatedAt:FieldValue.serverTimestamp(),
      expiresAt:expiry?Timestamp.fromDate(expiry):null
    },{merge:true}).then(()=>{
      console.log(`Set ${uid} to ${plan}${expiryArg?` through ${expiryArg}`:""}.`);
    }).catch(error=>{
      console.error("Could not update the plan:",error.message);
      process.exitCode=1;
    });
  }
}
