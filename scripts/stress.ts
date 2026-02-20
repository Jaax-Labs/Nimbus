// scripts/stress.ts
async function runStressTest() {
    console.log('🔥 Starting FreeRouter Stress Test...');
    const CONCURRENT_REQUESTS = 20;
    const API_KEY = process.env.ROUTER_API_KEYS?.split(',')[0] ?? '';

    if (!API_KEY) {
        console.log('⚠️  No ROUTER_API_KEYS found in env — requests will run unauthenticated.');
    }

    const payload = {
        model: 'code',
        messages: [{ role: 'user', content: 'Write a python script to calculate the fibonacci sequence.' }]
    };

    const start = Date.now();
    const promises = Array.from({ length: CONCURRENT_REQUESTS }).map((_, i) => {
        const reqStart = Date.now();
        return fetch('http://localhost:7766/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(API_KEY ? { 'Authorization': `Bearer ${API_KEY}` } : {})
            },
            body: JSON.stringify(payload)
        })
            .then(res => res.json())
            .then(data => {
                const latency = ((Date.now() - reqStart) / 1000).toFixed(2);
                const preview = data.choices?.[0]?.message?.content?.substring(0, 50) ?? '';
                const task = data._router?.task ?? '?';
                console.log(`  ✅ #${String(i).padStart(2, '0')} [${latency}s] task=${task} "${preview}..."`);
                return { id: i, success: true, preview };
            })
            .catch(err => {
                const latency = ((Date.now() - reqStart) / 1000).toFixed(2);
                console.log(`  ❌ #${String(i).padStart(2, '0')} [${latency}s] ${err.message}`);
                return { id: i, success: false, error: err.message };
            });
    });

    const results = await Promise.all(promises);
    const end = Date.now();

    const successes = results.filter(r => r.success).length;
    console.log(`\n📊 Results: ${successes}/${CONCURRENT_REQUESTS} succeeded in ${(end - start) / 1000}s`);

    if (successes === CONCURRENT_REQUESTS) {
        console.log('✅ STRESS TEST PASSED. The proxy is indestructible.');
    } else {
        console.log('❌ STRESS TEST FAILED. Check server logs for cascading 429s or timeouts.');
    }
}

runStressTest();
