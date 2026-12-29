const {Agent}=require('undici')

// Slow gateways may buffer the entire completion before sending any bytes.
// An AbortSignal bounds each complete request, including reading the body.
// Keep the default connection timeout, and leave other HTTP traffic alone.
module.exports=new Agent({headersTimeout:0,bodyTimeout:0})
