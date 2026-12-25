"use strict";

const {initializeApp}=require("firebase-admin/app");
const {getFirestore,FieldValue,Timestamp}=require("firebase-admin/firestore");

const [uid,grantId,type]=process.argv.slice(2);
const packs={
  eco:{weightedTokens:500000,apiBudgetFcfa:300},
  mixed:{weightedTokens:250000,apiBudgetFcfa:300}
};

if(!uid||!grantId||!packs[type]||!/^[a-zA-Z0-9_-]{1,100}$/.test(grantId)){
  console.error("Usage: npm run grant-pack -- <firebase-uid> <unique-grant-id> <eco|mixed>");
  process.exitCode=1;
}else{
  initializeApp();
  const db=getFirestore(),now=Date.now();
  const walletRef=db.doc(`users/${uid}/billing/wallet`);
  const grantRef=db.doc(`users/${uid}/billing/grants/${grantId}`);
  db.runTransaction(async transaction=>{
    const[walletSnapshot,grantSnapshot]=await Promise.all([transaction.get(walletRef),transaction.get(grantRef)]);
    if(grantSnapshot.exists)return false;
    const wallet=walletSnapshot.exists?walletSnapshot.data():{};
    const expiresAt=wallet.expiresAt&&typeof wallet.expiresAt.toMillis==="function"?wallet.expiresAt.toMillis():Number(wallet.expiresAt)||0;
    const active=expiresAt>now;
    const previousWindow=Number(wallet.rechargeWindowStartMs)||0;
    const sameWindow=previousWindow>now-86400000;
    const count=sameWindow?Number(wallet.rechargeCount24h)||0:0;
    if(count>=3)throw new Error("Maximum de trois recharges sur 24 heures atteint.");
    const pack=packs[type];
    transaction.set(walletRef,{
      weightedTokensRemaining:(active?Number(wallet.weightedTokensRemaining)||0:0)+pack.weightedTokens,
      reservedWeightedTokens:active?Number(wallet.reservedWeightedTokens)||0:0,
      apiBudgetFcfaRemaining:(active?Number(wallet.apiBudgetFcfaRemaining)||0:0)+pack.apiBudgetFcfa,
      reservedCostFcfa:active?Number(wallet.reservedCostFcfa)||0:0,
      expiresAt:Timestamp.fromMillis(now+30*86400000),
      rechargeWindowStartMs:sameWindow?previousWindow:now,rechargeCount24h:count+1,
      updatedAt:FieldValue.serverTimestamp()
    },{merge:true});
    transaction.create(grantRef,{type,weightedTokens:pack.weightedTokens,apiBudgetFcfa:pack.apiBudgetFcfa,createdAt:FieldValue.serverTimestamp()});
    return true;
  }).then(created=>{
    console.log(created?`Granted ${type} pack to ${uid}.`:`Grant ${grantId} already exists; no balance change.`);
  }).catch(error=>{
    console.error("Could not grant the pack:",error.message);
    process.exitCode=1;
  });
}
