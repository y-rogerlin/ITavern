declare module 'vue' {
  export interface GlobalComponents {
    HelpTip: typeof import('./components/ui/HelpTip.vue')['default'];
  }
}

export {};
