'use strict';
// What a paid MCP tool can be paid in (x402 Doctor and Fizzl Buy). @x402/mcp builds a tool's accepts once and takes whole-number
// amounts only, so the XRP Ledger is HTTP only: an amount in RLUSD is a decimal ("0.01"), and XRP's follows a rate (a function).
const mcpOptions = (options) => options.filter((option) => typeof option.price !== 'function' && !String(option.network).startsWith('xrpl:'));

// accepts[] for a paid tool from the supported kinds the HTTP paywall fetched at start. Only
// when those aren't there yet are the facilitators asked: initialize() empties the kinds the
// paywall shares and asks every facilitator again, so running it while one was slow or down
// left every paid route without that network, answering 500 until a restart (14 Oct, 04:11 UTC).
async function requirementsFor(resourceServer, options) {
  const build = async () => {
    const accepts = [];
    for (const option of mcpOptions(options)) accepts.push(...(await resourceServer.buildPaymentRequirements(option)));
    return accepts;
  };
  try {
    return await build();
  } catch {
    await resourceServer.initialize();
    return build();
  }
}

module.exports = { mcpOptions, requirementsFor };
