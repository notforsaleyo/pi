# nofsterm12

[Monad ABXY의 움돋(umdot)](https://github.com/MonadABXY/umdot-font)을 터미널과 [nofs-theme](../local-packages/nofs-theme/)에 맞게 수정한 픽셀 글꼴입니다. 원작자가 배포하는 공식 버전은 아닙니다.

## 사용법

1. [Regular](./nofsterm12.ttf)와 [Bold](./nofsterm12_bold.ttf)를 설치합니다.
2. 터미널의 글꼴 패밀리를 `nofsterm12`로 설정합니다. 권장 크기는 12px(9pt) 또는 그 정수 배수입니다.
3. Pi에서 `/pua`를 실행할 때마다 전용 글리프와 표준 점자가 번갈아 적용됩니다. `/pua on`은 전용 글리프를, `/pua off`는 표준 점자를 사용합니다. 설정은 다음 실행에도 유지됩니다.

## 추가한 글리프

- `U+F000`~`U+F0FF` (Regular, Bold): 하단 물결과 두 칸짜리 상태 스피너에 쓰는 점자 패턴 256종입니다.
- `U+F100`~`U+F140` (Regular): 입력창과 푸터의 컨텍스트 미터입니다. 8×8 내부를 왼쪽 위부터 오른쪽으로 한 픽셀씩 채우며, 빈 상태부터 가득 찬 상태까지 65단계입니다.

## 라이선스

두 글꼴은 원본과 동일한 [SIL Open Font License 1.1](./OFL.txt)로 배포합니다. 재배포할 때는 원작의 저작권 고지와 라이선스 전문이 담긴 `OFL.txt`를 함께 포함하십시오. 글꼴 자체만 따로 판매할 수는 없습니다.

- Copyright 2025 Monad ABXY (https://monadabxy.com).
- Copyright 2024 The Gulim and Dotum Project Authors (https://github.com/googlefonts/gulim)
