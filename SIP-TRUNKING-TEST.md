# SIP Trunking HD Audio Test

## Overview

We've created a **parallel implementation** for testing HD voice quality using Twilio's SIP Trunking capabilities, without breaking the existing MediaStream functionality.

## Architecture

```
┌─────────────────────────────────────────────────────┐
│  EXISTING: /media-stream (8kHz mulaw)              │
│  ✅ Production-ready, working                       │
│  - 8kHz sample rate                                 │
│  - mulaw encoding                                   │
│  - Compatible with all Twilio MediaStream           │
└─────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────┐
│  NEW: /sip-trunk (16kHz linear16 HD)               │
│  🔥 Experimental HD audio test                      │
│  - 16kHz sample rate (double the frequency!)       │
│  - linear16 PCM encoding (lossless)                │
│  - Better source audio to Twilio                    │
└─────────────────────────────────────────────────────┘
```

## What's Different?

### Audio Pipeline Comparison

**MediaStream (8kHz mulaw):**
```
OpenAI TTS (24kHz) 
  ↓ Downsample to 8kHz
  ↓ Compress to mulaw (lossy)
Twilio (8kHz mulaw)
  ↓ Convert to PSTN
Phone (8kHz)
```

**SIP Trunking (16kHz linear16):**
```
OpenAI TTS (24kHz)
  ↓ Downsample to 16kHz (HD!)
  ↓ Keep as linear16 PCM (lossless!)
Twilio (16kHz PCM) ← Better source audio!
  ↓ Convert to PSTN (still 8kHz at end)
Phone (8kHz, but better quality source)
```

## Key Benefits

1. **No pre-degradation**: We send Twilio 16kHz lossless audio instead of pre-compressed 8kHz mulaw
2. **Better codecs available**: SIP Trunking supports Opus (Limited Availability) for potential future HD
3. **Parallel testing**: Existing MediaStream continues working while we test
4. **Easy comparison**: Same TTS model, different audio pipeline

## Files Created

- `src/sip-handler.ts` - New SIP Trunking handler (mirrors mediastream logic)
- `test-sip-hd.ts` - Test script to make calls with HD audio
- `SIP-TRUNKING-TEST.md` - This documentation

## Files Modified

- `src/index.ts` - Added `/sip-trunk` endpoint alongside `/media-stream`

## Testing

### 1. Start the realtime service

```bash
cd services/realtime
bun run src/index.ts
```

You should see:
```
✅ WebSocket server listening on port 8002
   ws://localhost:8002/v1/realtime
   ws://localhost:8002/media-stream (Twilio 8kHz)
   ws://localhost:8002/sip-trunk (🔥 HD Audio Test)
```

### 2. Make a test call

```bash
bun test-sip-hd.ts +1234567890
```

### 3. Compare quality

1. Make a call using standard MediaStream (existing outreach agent)
2. Make a call using SIP Trunking (test script)
3. Compare audio quality on the receiving end

## What to Expect

**Reality Check:**
- PSTN will still be 8kHz at the phone endpoint
- BUT the source audio to Twilio is MUCH better (16kHz lossless vs 8kHz compressed)
- Twilio's codec conversion will have better quality input to work with
- Result: Noticeably clearer audio despite final 8kHz limitation

## Next Steps (If This Works)

1. **Request Opus codec access from Twilio Sales**
   - Opus can do 48kHz full HD
   - Currently "Limited Availability"
   - Might work end-to-end on some carriers

2. **Switch outreach agent to use `/sip-trunk`**
   - Update `platform/agents/outreach/src/observation/mediastream.ts`
   - Change URL from `/media-stream` to `/sip-trunk`

3. **Test with different carriers**
   - Some carriers support HD codecs better than others
   - AT&T, Verizon, T-Mobile handle VoLTE differently

## Troubleshooting

### If audio is garbled:

Check Twilio MediaStream format expectations:
- MediaStream ONLY accepts 8kHz mulaw
- SIP Trunking should accept 16kHz but might need specific config
- May need to configure codec preferences in Twilio console

### If call doesn't connect:

- Verify ngrok tunnel is running and pointing to port 8002
- Check Twilio console for call logs
- Verify WebSocket connection in realtime service logs

### If audio quality is identical:

- Twilio might be normalizing everything to 8kHz anyway
- This tells us we need to actually use SIP Trunking with Opus codec
- Contact Twilio Sales for Limited Availability codecs

## Technical Notes

### Why Not Just Use MediaStream with 16kHz?

MediaStream protocol specification:
- **Fixed format**: 8kHz, mulaw, mono
- **Cannot be changed** without breaking Twilio compatibility
- Must use SIP Trunking for flexible codec support

### Twilio Codec Support

**MediaStream:**
- PCMU (G.711 mulaw) @ 8kHz only

**SIP Trunking (GA - Generally Available):**
- PCMU @ 8kHz
- PCMA @ 8kHz

**SIP Trunking (LA - Limited Availability):**
- Opus @ up to 48kHz 🔥
- G.729 @ 8kHz
- AMR-NB @ 8kHz

### Future: True HD Voice

To get TRUE HD voice (16kHz to the phone):
1. Contact Twilio Sales for Opus codec access
2. User's carrier must support VoLTE with AMR-WB/Opus
3. Both endpoints stay on LTE (no PSTN fallback)
4. This is rare but technically possible on modern networks

## Results Log

Document your test results here:

### Test 1: [Date]
- **Config**: 16kHz linear16 PCM
- **Quality**: [Your notes]
- **Comparison to 8kHz mulaw**: [Your notes]

---

**Bottom Line**: We're giving Twilio the best possible audio source. Let Twilio worry about the final codec conversion. This should sound noticeably better even if PSTN is still 8kHz at the end.
