#!/usr/bin/env bun
/**
 * Test script for Coqui TTS provider
 */

import { CoquiTTSProvider } from './src/providers/tts/coqui'
import { writeFileSync } from 'fs'

async function test() {
  console.log('🧪 Testing Coqui TTS Provider...\n')
  
  const tts = new CoquiTTSProvider({
    provider: 'coqui',
    apiKey: 'http://localhost:5002',
    voice: 'custom'
  })
  
  const text = 'Hello from Hyper OS. This is a test of the Coqui text to speech system with voice cloning.'
  
  console.log(`📝 Text: ${text}`)
  console.log(`🎤 Synthesizing with voice cloning...\n`)
  
  const chunks: Buffer[] = []
  
  try {
    for await (const chunk of tts.synthesize(text)) {
      chunks.push(chunk)
      console.log(`📦 Received chunk: ${chunk.length} bytes`)
    }
    
    const fullAudio = Buffer.concat(chunks)
    const outputPath = '/tmp/coqui-test.mulaw'
    writeFileSync(outputPath, fullAudio)
    
    console.log(`\n✅ Success!`)
    console.log(`📊 Total audio: ${fullAudio.length} bytes`)
    console.log(`💾 Saved to: ${outputPath}`)
    console.log(`\n🎧 To convert to WAV:`)
    console.log(`   ffmpeg -f mulaw -ar 8000 -ac 1 -i ${outputPath} /tmp/coqui-test.wav`)
    
  } catch (error) {
    console.error(`\n❌ Error:`, error)
    process.exit(1)
  }
}

test()
