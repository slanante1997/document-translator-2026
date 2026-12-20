import type { Routes } from '@angular/router';
import { HomeComponent } from './home.component';

export const routes: Routes = [
  { path: '', component: HomeComponent, title: 'Document Translator' },
  {
    path: 'loads',
    // Lazy, so the translator page does not pay for the planner.
    loadComponent: () => import('./loads/loads-page.component').then((m) => m.LoadsPageComponent),
    title: 'Load planner',
  },
  { path: '**', redirectTo: '' },
];
