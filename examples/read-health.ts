/** Print one position's health factor (read only, no key needed). */
import { BlendPool, RpcChain } from "../src/index.js";
import { network, required } from "./env.js";

const chain = new RpcChain(network());
const pool = new BlendPool(chain, required("BLEND_POOL_ID"));
const health = await pool.health(required("BORROWER"));
console.log(`health factor: ${health.healthFactor}`);
console.log(`collateral (effective): ${health.collateralBase}`);
console.log(`liabilities (effective): ${health.liabilityBase}`);
