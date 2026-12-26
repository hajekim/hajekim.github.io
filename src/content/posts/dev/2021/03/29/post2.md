---
title: Oh My ZSH — Terminal Hostname 숨기기
pubDatetime: 2021-03-29T21:00:00+0900
description: 업무하다 보면 터미널 한 줄에서 명령어를 전부 표시하기 어려운 경우가 종종 있습니다. 물론 Oh My ZSH 테마를 바꾸는
  것도 방법이겠지요. 저는 Hostname을 가려서 좀 더 공간을 확보해보겠습니다!
categories:
- dev
tags:
- macOS
- ZSH
- iTerm2
- 개발환경
---

업무하다 보면 터미널 한 줄에서 명령어를 전부 표시하기 어려운 경우가 종종 있습니다.
물론 Oh My ZSH 테마를 바꾸는 것도 방법이겠지요.
저는 Hostname을 가려서 좀 더 공간을 확보해보겠습니다!


### Code

> **참고**: 아래 `prompt_context()` 오버라이드는 Oh My ZSH의 `agnoster` 테마 기준입니다. 기존 `~/.zshrc` 내용을 유지하려면 반드시 추가 리다이렉션(`>>`)을 사용하세요.

```bash
cat << 'EOF' >> ~/.zshrc
# Hide Hostname
prompt_context() {
 if [[ "$USER" != "$DEFAULT_USER" || -n "$SSH_CLIENT" ]]; then
   prompt_segment black default "%(!.%{%F{yellow}%}.)$USER"
 fi
}

EOF
```


### Before
![](/assets/image/posts/2021-03-29-post2/before.png)

### After
![](/assets/image/posts/2021-03-29-post2/after.png)
