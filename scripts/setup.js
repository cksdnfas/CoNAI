#!/usr/bin/env node

const fs = require('fs');

console.log('CoNAI 환경 설정을 준비합니다.');
console.log('서버가 시작될 때 설정한 데이터 경로에 필요한 폴더를 만듭니다.');

if (fs.existsSync('.env')) {
  console.log('기존 .env를 유지합니다.');
} else {
  fs.copyFileSync('.env.example', '.env', fs.constants.COPYFILE_EXCL);
  console.log('.env를 만들었습니다.');
}

console.log('\n📦 의존성 설치 가이드:');
console.log('  루트 디렉토리에서: npm install (shared/backend/frontend 워크스페이스 포함)');
console.log('\n🚀 개발 서버 실행:');
console.log('  - 전체 실행: npm run dev');
console.log('  - 프론트엔드만: npm run dev:frontend');
console.log('  - 백엔드만: npm run dev:backend');

console.log('\n✨ 설정이 완료되었습니다!');
console.log('💡 .env 파일에서 필요한 설정을 수정해주세요.');
