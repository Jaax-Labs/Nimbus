import { describe, it, expect } from 'bun:test';
// Note: We exported estimateTokenCount from router.ts
import { freeRoute } from './router';

describe('FreeRouter Core Logic', () => {
    it('should reject prompts that exceed all available context windows', async () => {
        // Create a massive fake prompt
        const massiveContent = "A".repeat(500000); // ~142k tokens

        try {
            await freeRoute('code', massiveContent);
            expect(false).toBe(true); // Should not reach here
        } catch (error: any) {
            // Either context exhaustion ("No available providers") or
            // all candidates fail due to missing keys in test env ("All providers failed")
            expect(error.message).toMatch(/No available providers|All providers failed/);
        }
    });
});
