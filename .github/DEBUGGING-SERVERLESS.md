# Debugging Serverless Function Errors - A Systematic Approach

This guide documents the methodology for debugging and resolving serverless function errors, specifically focused on Vercel deployment but applicable to AWS Lambda, Cloudflare Workers, and other serverless platforms.

## 📋 Quick Reference: Common Serverless Errors

| Error | Primary Cause | Quick Fix |
|-------|---------------|-----------|
| `FUNCTION_INVOCATION_FAILED` | Timeout or unhandled exception | Add timeout wrapper, increase `maxDuration` |
| `MODULE_NOT_FOUND` | Missing dependency or file not committed | Check git status, verify dependencies in package.json |
| `OUT_OF_MEMORY` | Large data structures or memory leak | Reduce payload size, stream data, increase memory limit |
| `COLD_START_TIMEOUT` | Initialization takes too long | Lazy-load dependencies, reduce bundle size |

---

## 🔍 5-Step Debugging Framework

### Step 1: Identify the Error Pattern

**What to do:**
- Read the exact error message from logs
- Note the timing (does it happen on first request? all requests?)
- Check if it works locally but fails in production

**Key questions:**
- Does the error occur consistently or intermittently?
- Is there a pattern (certain routes, certain times)?
- What changed in the last deployment?

### Step 2: Analyze the Root Cause

**Look for:**
- **Time**: Are operations taking too long?
- **Memory**: Are you loading large files/data?
- **Dependencies**: Are all modules available?
- **Environment**: Are env variables set correctly?
- **State**: Are you assuming persistent state?

**Common misconceptions:**
- ❌ "It works locally, so it should work in serverless"
- ❌ "Serverless is just like a regular server"
- ❌ "I can keep connections/state between requests"
- ❌ "Default timeouts are sufficient for all use cases"

### Step 3: Understand the Underlying Concept

**Serverless mental model:**
Think of serverless functions as **vending machines**, not restaurants:
- **Vending Machine (Serverless)**: Insert coin → get snack → reset
- **Restaurant (Traditional Server)**: Sit down → order multiple courses → pay at end

**Key characteristics:**
- ⏱️ **Time-boxed**: Must complete within strict limits
- 🔄 **Stateless**: No guarantee of persistent memory between invocations
- ❄️ **Cold starts**: First request initializes everything
- 💰 **Pay-per-use**: Billed by execution time + memory

**Platform limits:**

| Platform | Free Tier Timeout | Max Timeout | Memory Limit |
|----------|-------------------|-------------|--------------|
| Vercel Hobby | 10s | 10s | 1024 MB |
| Vercel Pro | 60s | 300s | 3008 MB |
| AWS Lambda | 15min | 15min | 10240 MB |
| Cloudflare Workers | 50ms CPU | 30s wall | 128 MB |
| Google Cloud Functions | 60s | 540s | 8192 MB |

### Step 4: Recognize Warning Signs

**Code smells that indicate serverless issues:**

#### ❌ Sequential Awaits (Slow)
```javascript
// BAD: Each request waits for previous
const result1 = await api1.fetch();
const result2 = await api2.fetch();
const result3 = await api3.fetch();
// Total time: 3-5 seconds per API = 9-15s
```

#### ✅ Parallel Promises (Fast)
```javascript
// GOOD: All requests happen simultaneously
const [result1, result2, result3] = await Promise.all([
    api1.fetch(),
    api2.fetch(),
    api3.fetch()
]);
// Total time: max(api1, api2, api3) = 3-5s
```

#### ❌ No Timeout Protection
```javascript
// BAD: Waits forever if API is slow
const response = await fetch(url);
```

#### ✅ Timeout with AbortController
```javascript
// GOOD: Fails fast after 5 seconds
const controller = new AbortController();
const timeoutId = setTimeout(() => controller.abort(), 5000);
const response = await fetch(url, { signal: controller.signal });
clearTimeout(timeoutId);
```

#### ❌ Unbounded Operations
```javascript
// BAD: Could run forever
while (hasMorePages) {
    const page = await fetchPage(nextUrl);
    // ...
}
```

#### ✅ Bounded with Safety Limits
```javascript
// GOOD: Maximum 10 pages
for (let page = 0; page < 10 && hasMorePages; page++) {
    const pageData = await fetchPage(nextUrl);
    // ...
}
```

#### ❌ Large File Processing
```javascript
// BAD: Loads entire 100MB file into memory
const torrentFile = await axios.get(url);
const parsed = parseTorrent(torrentFile.data);
```

#### ✅ Streaming or External Storage
```javascript
// GOOD: Stream or use CDN/S3
const stream = await axios.get(url, { responseType: 'stream' });
// Or: Store in S3 and return URL
```

### Step 5: Implement the Fix + Alternatives

**Immediate fix (Timeout Wrapper):**
```javascript
const timeoutPromise = new Promise((_, reject) => 
    setTimeout(() => reject(new Error('Timeout')), 25000)
);

try {
    return await Promise.race([
        actualWork(),
        timeoutPromise
    ]);
} catch (error) {
    console.error('Function timed out:', error);
    return fallbackResponse;
}
```

**Configuration fix (Vercel):**
```json
{
    "version": 2,
    "builds": [{
        "src": "serverless.js",
        "use": "@vercel/node",
        "config": {
            "maxDuration": 30
        }
    }]
}
```

**Alternative approaches:**

1. **Progressive Loading**: Return partial results, stream the rest
2. **Background Jobs**: Queue heavy work, return immediately
3. **Edge Caching**: Cache responses at CDN level
4. **Selective Loading**: Only fetch what's absolutely needed
5. **Lazy Initialization**: Don't initialize everything on cold start

---

## 🛠️ Practical Fixes for Common Issues

### Issue: FUNCTION_INVOCATION_FAILED

**Symptoms:**
- Works locally, fails on Vercel
- Inconsistent failures
- "Task timed out" or "Function invocation failed"

**Solution:**
```javascript
// 1. Add overall timeout (stay under platform limit)
const TIMEOUT_MS = 25000; // 25s for 30s limit

// 2. Wrap main logic
const timeoutPromise = new Promise((_, reject) => 
    setTimeout(() => reject(new Error('Timeout')), TIMEOUT_MS)
);

// 3. Race against timeout
return await Promise.race([workPromise, timeoutPromise]);

// 4. Update vercel.json
{
    "builds": [{
        "config": { "maxDuration": 30 }
    }]
}
```

### Issue: MODULE_NOT_FOUND

**Symptoms:**
- Works locally
- "Cannot find module '../path/to/file'"
- Only on deployment

**Solution:**
```bash
# 1. Check git status
git status

# 2. Ensure file is tracked
git add src/path/to/missing-file.js

# 3. Commit and push
git commit -m "Add missing file"
git push

# 4. If it's a dependency
npm install missing-package --save
```

### Issue: Environment Variables Not Available

**Symptoms:**
- `process.env.VAR_NAME` is undefined
- Works with local `.env` file

**Solution:**
```bash
# Via CLI
vercel env add VARIABLE_NAME

# Or via dashboard
# 1. Go to project settings
# 2. Environment Variables tab
# 3. Add each variable
# 4. Select environments (Production, Preview, Development)
# 5. Redeploy
```

### Issue: Cold Start Performance

**Symptoms:**
- First request very slow (5-10s)
- Subsequent requests fast (<1s)

**Solution:**
```javascript
// 1. Lazy-load heavy dependencies
let heavyLib;
async function getHeavyLib() {
    if (!heavyLib) {
        heavyLib = await import('heavy-library');
    }
    return heavyLib;
}

// 2. Keep connections warm (outside handler)
const dbConnection = createConnection(); // Reused across invocations

// 3. Reduce bundle size
// - Use tree-shaking
// - Avoid importing entire libraries
// - Use dynamic imports for optional features
```

---

## 📊 Monitoring & Debugging Tools

### Enable Detailed Logging

```javascript
// Add timing information
const start = Date.now();
const result = await expensiveOperation();
console.log(`Operation took ${Date.now() - start}ms`);

// Log memory usage
console.log('Memory:', process.memoryUsage());

// Log environment
console.log('Node version:', process.version);
console.log('Platform:', process.platform);
```

### Vercel Logs

```bash
# Real-time logs
vercel logs --follow

# Logs for specific deployment
vercel logs [deployment-url]

# Filter by function
vercel logs --function=api/handler
```

### Performance Monitoring

```javascript
// Track critical paths
const timings = {};

timings.start = Date.now();
await omdbRequest();
timings.omdb = Date.now();

await trackerSearch();
timings.search = Date.now();

await formatResults();
timings.format = Date.now();

console.log('Timings:', {
    omdb: timings.omdb - timings.start,
    search: timings.search - timings.omdb,
    format: timings.format - timings.search,
    total: timings.format - timings.start
});
```

---

## 🎯 Best Practices Checklist

### Before Deployment

- [ ] All external API calls have timeouts
- [ ] Function has overall timeout wrapper
- [ ] Environment variables documented in `.env.example`
- [ ] Environment variables added to Vercel project
- [ ] `maxDuration` set appropriately in `vercel.json`
- [ ] Using `@vercel/node` (not deprecated `@now/node`)
- [ ] All files committed to git (check `git status`)
- [ ] Dependencies in `package.json` match what's imported
- [ ] Memory usage profiled (no large objects in memory)
- [ ] Cold start time tested (<3s ideally)

### After Deployment

- [ ] Test with Vercel preview URL
- [ ] Check logs for errors/warnings
- [ ] Measure response times
- [ ] Test edge cases (missing data, slow APIs)
- [ ] Monitor error rates
- [ ] Set up alerts for failures

### Production Monitoring

- [ ] Log execution times per operation
- [ ] Track memory usage trends
- [ ] Monitor cold start frequency
- [ ] Alert on timeout rate >1%
- [ ] Review error logs weekly

---

## 🔄 Migration Checklist: Local → Serverless

When moving from local development to serverless:

| Local Behavior | Serverless Equivalent | Action Required |
|----------------|----------------------|-----------------|
| Unlimited time | 10-300s limit | Add timeouts, optimize |
| File system access | Limited `/tmp` | Use cloud storage (S3) |
| Global variables persist | May reset anytime | Use external state (Redis/DB) |
| Single process | Multiple instances | Design for concurrency |
| Dev dependencies available | Only prod dependencies | Ensure `package.json` correct |
| `.env` file loaded | Must configure platform | Add env vars to Vercel |
| WebSockets stay open | Connections don't persist | Use serverless-friendly protocols |
| Large memory available | 128MB-3GB limit | Optimize memory usage |

---

## 📚 Additional Resources

- [Vercel Documentation: Serverless Functions](https://vercel.com/docs/functions)
- [AWS Lambda Best Practices](https://docs.aws.amazon.com/lambda/latest/dg/best-practices.html)
- [Cloudflare Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)
- [Serverless Framework](https://www.serverless.com/)

---

## 💡 Key Takeaways

1. **Serverless is fundamentally different** from traditional servers - embrace the constraints
2. **Timeouts are your friend** - set them everywhere, fail fast
3. **Parallel over sequential** - use `Promise.all()` aggressively
4. **Stateless by design** - external state only (Redis, DB, S3)
5. **Cold starts are real** - minimize initialization, lazy-load when possible
6. **Monitor everything** - you can't fix what you can't measure
7. **Plan for failures** - timeouts, retries, graceful degradation

---

**Last Updated:** February 11, 2026  
**Project:** Stremio Zamunda Addon  
**Author:** Development Team
