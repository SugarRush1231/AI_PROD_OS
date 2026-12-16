// Kie 영상 모델별 입력 만들기 (서버 route에서 사용, 테스트 가능하게 분리)
const SEEDANCE_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'];

// Seedance 2.0 Mini: 480p/720p, 4~15초. 참고 이미지는 최대 9장(multimodal reference)
// - generate_audio는 Kie 기본값이 true라 꼭 false로 보냄 (소리 생성 시 값이 달라질 수 있음)
// - 참고 이미지가 있으면 비율은 adaptive(이미지에 맞춤), 없으면 고른 비율 또는 9:16
function seedanceMiniInput({ prompt, duration, resolution, aspect_ratio, refUrls = [] }) {
    const seconds = Math.min(15, Math.max(4, Number.parseInt(duration, 10) || 6));
    const input = {
        prompt,
        resolution: resolution === '720p' ? '720p' : '480p',
        duration: seconds,
        generate_audio: false,
        aspect_ratio: refUrls.length ? 'adaptive' : (SEEDANCE_RATIOS.includes(aspect_ratio) ? aspect_ratio : '9:16')
    };
    if (refUrls.length) input.reference_image_urls = refUrls.slice(0, 9);
    return input;
}

module.exports = { seedanceMiniInput };
