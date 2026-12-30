/**
 * Copyright (c) 2025 Hyper, Inc.
 * 
 * TEST: SIP Trunking HD Audio
 * 
 * This script tests making a call with the new /sip-trunk endpoint
 * which uses 16kHz linear16 PCM (HD audio) instead of 8kHz mulaw
 */

import twilio from 'twilio'
import dotenv from 'dotenv'

dotenv.config()

// Ensure XAI key is loaded
if (!process.env.XAI_API_KEY) {
  console.error('❌ XAI_API_KEY not found! Add it to your .env file')
  process.exit(1)
}

const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID!
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN!
const TWILIO_PHONE = process.env.TWILIO_PHONE_NUMBER!
const PLATFORM_URL = process.env.PLATFORM_URL || 'https://aaaae21fe491.ngrok-free.app'

async function testSIPHDCall(toNumber: string) {
  console.log('🔥 TESTING SIP TRUNKING (G.711 PCMU)')
  console.log('=====================================')
  console.log(`To: ${toNumber}`)
  console.log(`Using: ${PLATFORM_URL}/sip-trunk`)
  console.log(`XAI Key: ${process.env.XAI_API_KEY ? '✅ Loaded' : '❌ Missing'}`)
  console.log(`OpenAI Key: ${process.env.OPENAI_API_KEY ? '✅ Loaded' : '❌ Missing'}`)
  console.log('')

  const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)

  try {
    const call = await client.calls.create({
      from: TWILIO_PHONE,
      to: toNumber,
      twiml: `<?xml version="1.0" encoding="UTF-8"?>
        <Response>
          <Connect>
            <Stream url="${PLATFORM_URL.replace('https://', 'wss://').replace('http://', 'ws://')}/sip-trunk">
              <Parameter name="agentId" value="sip-trunk-test" />
              <Parameter name="config" value='${JSON.stringify({
                ttsProvider: 'openai',
                ttsModel: 'tts-1-hd',
                ttsVoice: 'nova',
                  ttsSpeed: 0.95,
                  sttProvider: 'deepgram',
                  sttModel: 'nova-2-phonecall',
                  llmProvider: 'grok',
                  llmModel: 'grok-4-fast-reasoning',
                  maxTokens: 100,
                  systemPrompt: 'You are a friendly AI testing SIP trunking. Your name is Nova. Be casual and conversational. Keep responses very short - under 10 seconds. Always respond with voice - never stay silent.',
                  firstMessage: 'Hi! Testing SIP trunking with G.711 codec. Can you hear me clearly?',
                audioSampleRate: 8000,
                 audioEncoding: 'mulaw'
              })}' />
            </Stream>
          </Connect>
        </Response>`,
      statusCallback: `${PLATFORM_URL}/call-status`,
      statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
    })

    console.log('✅ Call initiated!')
    console.log(`   Call SID: ${call.sid}`)
    console.log(`   Status: ${call.status}`)
    console.log('')
    console.log('🎧 AUDIO CONFIG:')
    console.log('   Codec: G.711 PCMU (μ-law)')
    console.log('   Sample Rate: 8kHz')
    console.log('   TTS: OpenAI tts-1-hd')
    console.log('')
    console.log('📊 This uses proper SIP trunking codecs instead of WebRTC!')

  } catch (error: any) {
    console.error('❌ Error:', error.message)
    if (error.moreInfo) {
      console.error('   More info:', error.moreInfo)
    }
  }
}

// Get phone number from command line
const toNumber = process.argv[2]

if (!toNumber) {
  console.error('Usage: bun test-sip-hd.ts +1234567890')
  process.exit(1)
}

testSIPHDCall(toNumber)
