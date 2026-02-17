import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  srcDir: 'src',
  manifest: {
    name: 'Qualtrics XM AI Auto-Answer',
    description:
      'AI-assisted Qualtrics XM survey automation tool for authorized testing and research workflows.',
    permissions: ['storage', 'tabs', 'activeTab', 'scripting'],
    host_permissions: ['http://*/*', 'https://*/*'],
  },
});
